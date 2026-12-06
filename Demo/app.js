/* 多旋翼模拟飞行 · AI 动作评估 Demo
 * 结构：场景/机型 → 输入(手柄/键盘) → 姿态模式物理 → 科目状态机 → 事件检测 → 规则评分 + 诊断 → AI 点评
 * 所有评分阈值集中在 SCORING，事件阈值在 THRESH，请按机构教员评分表调整。
 */
(() => {
'use strict';

const D2R = Math.PI / 180;

// ================= 1. 基础配置 =================
const CFG = {
  g: 9.81,
  hoverThrottle: 0.5,      // 油门中位 = 悬停
  deadband: 0.03,
  recordHz: 30,
  substep: 0.005,          // 物理固定子步长
  limit: { hover: 90, eight: 150, route: 240 },   // 科目时限（秒）
};

// ===== 评分标准：value <= good 得满分，value >= bad 得 0 分，中间线性 =====
// >>> 请按机构教员的评分表调整这里的 good / bad / pts <<<
const SCORING = {
  hover: [
    { key: 'avgHoriz',  name: '平均水平偏差', unit: 'm', good: 0.3, bad: 1.5, pts: 35 },
    { key: 'maxHoriz',  name: '最大水平偏差', unit: 'm', good: 0.6, bad: 2.0, pts: 15 },
    { key: 'altStd',    name: '高度波动(标准差)', unit: 'm', good: 0.15, bad: 0.8, pts: 25 },
    { key: 'yawDrift',  name: '机头偏转(最大)', unit: '°', good: 10, bad: 45, pts: 15 },
    { key: 'reversals', name: '修正频率(次/10秒)', unit: '', good: 6, bad: 20, pts: 10 },
  ],
  eight: [
    { key: 'completion', name: '航点完成度', unit: '%', good: 100, bad: 20, pts: 20, higherBetter: true },
    { key: 'avgCross',   name: '平均轨迹偏差', unit: 'm', good: 0.4, bad: 2.0, pts: 30 },
    { key: 'altStd',     name: '高度波动(标准差)', unit: 'm', good: 0.2, bad: 1.0, pts: 20 },
    { key: 'speedCV',    name: '速度不均匀度', unit: '', good: 0.15, bad: 0.6, pts: 15 },
    { key: 'headingErr', name: '机头与航向夹角(平均)', unit: '°', good: 15, bad: 60, pts: 15, optional: 'heading' },
  ],
  route: [
    { key: 'completion', name: '航线完成度', unit: '%', good: 100, bad: 40, pts: 30, higherBetter: true },
    { key: 'avgOffRoute', name: '平均偏离航线', unit: 'm', good: 1.5, bad: 8, pts: 25 },
    { key: 'altErr',     name: '高度保持(平均偏差)', unit: 'm', good: 0.8, bad: 4, pts: 15 },
    { key: 'landDist',   name: '投放点偏差', unit: 'm', good: 0.6, bad: 4, pts: 20 },
    { key: 'landSpeed',  name: '接地垂直速度', unit: 'm/s', good: 0.6, bad: 2.5, pts: 10 },
  ],
};

// ===== 问题事件阈值（按机构要求调整）=====
const THRESH = {
  altDrop: -3.0,        // 垂直速度低于此值 → 高度骤降（米/秒）
  altDropMinAlt: 2.0,   // 离地高于此高度才判定
  offRouteWarn: 4.0,    // 偏离航线提示（米）
  offRouteBad: 7.0,     // 偏离航线记问题（米）
  obstacleNear: 1.8,    // 离障碍物过近（米）
  headingErr: 55,       // 机头与航向夹角（度）
  headingSpeed: 2.0,    // 速度高于此值才判机头方向（米/秒）
  speedJitter: 0.45,    // 速度变异系数
  sharpTurnYaw: 1.6,    // 物流机急转阈值（弧度/秒）
  sharpTurnSpeed: 3.5,
  overcorrect: 4,       // 1.2 秒内副翼反向次数
  hardLand: 1.8,        // 接地垂直速度（米/秒）
  hoverDrift: 1.2,      // 悬停偏移提示（米）
  eventPenaltyBad: 8,   // 每个严重问题扣分
  eventPenaltyMid: 3,   // 每个一般问题扣分
  eventPenaltyCap: 30,  // 问题扣分上限
};

// ================= 2. 工具 =================
const $ = id => document.getElementById(id);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const mean = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0;
const std = a => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(mean(a.map(x => (x - m) ** 2))); };
const wrapAngle = a => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
const deg = r => r * 180 / Math.PI;
const fmt = (v, d = 2) => (v === undefined || v === null || isNaN(v)) ? '--' : Number(v).toFixed(d);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const mmss = t => `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

function toast(msg, ms = 3000) {
  const t = $('toast');
  t.textContent = msg; t.style.display = '';
  clearTimeout(t._h); t._h = setTimeout(() => { t.style.display = 'none'; }, ms);
}
let warnH = 0;
function setWarn(text, mid) {
  const w = $('warn');
  if (!text) { w.style.display = 'none'; return; }
  w.textContent = text;
  w.className = mid ? 'mid' : '';
  w.style.display = 'block';
  clearTimeout(warnH);
  warnH = setTimeout(() => { w.style.display = 'none'; }, 2200);
}
function setPrompt(s) { const p = $('prompt'); if (p.textContent !== s) p.textContent = s; }

// ================= 3. 机型 =================
// 物理参数决定手感：最大倾角 → 最大水平加速度；attResponse → 姿态跟随快慢；
// dragH → 收杆后滑行距离（越小越“刹不住”）；thrustLag → 油门响应延迟；windGain → 抗风能力
const DRONES = {
  trainer: {
    id: 'trainer', name: '入门训练机', desc: '轻、灵敏，练基本功用它，动作反馈快。',
    size: 0.85, body: 0x2f6fb5, accent: 0xff6b6b,
    maxTilt: 30 * D2R, attResponse: 13, maxYawRate: 150 * D2R,
    dragH: 1.15, dragV: 1.7, thrustLag: 0.06, windGain: 1.0, mass: 0.45, cargo: false, gimbal: false,
  },
  camera: {
    id: 'camera', name: '航拍机', desc: '中等手感，巡航稳，转向比训练机慢一点。',
    size: 1.0, body: 0x35505e, accent: 0xffd166,
    maxTilt: 22 * D2R, attResponse: 8, maxYawRate: 110 * D2R,
    dragH: 0.8, dragV: 1.5, thrustLag: 0.13, windGain: 0.65, mass: 1.2, cargo: false, gimbal: true,
  },
  cargo: {
    id: 'cargo', name: '轻型物流机', desc: '自重 3 公斤带货，惯性大、刹车慢、最大倾角小。',
    size: 1.25, body: 0x8a6d3b, accent: 0x3fb950,
    maxTilt: 13 * D2R, attResponse: 4.5, maxYawRate: 65 * D2R,
    dragH: 0.5, dragV: 1.15, thrustLag: 0.3, windGain: 0.35, mass: 3.2, cargo: true, gimbal: false,
  },
};

// ================= 4. 场景与科目 =================
const SCENES = {
  training: { id: 'training', name: '训练场', desc: '平地，练定点悬停和水平 8 字', world: 'training', tasks: ['hover', 'eight'] },
  city:     { id: 'city', name: '城市配送', desc: '楼宇之间走航线，最后楼顶投送', world: 'city', tasks: ['cityRoute'] },
  mountain: { id: 'mountain', name: '山区林地投送', desc: '起伏地形和树木，山坡投放点', world: 'mountain', tasks: ['mtnRoute'] },
};

const TASKS = {
  hover: {
    id: 'hover', name: '定点悬停', scene: 'training', kind: 'hover',
    desc: '飞到光圈，稳住 15 秒', limit: CFG.limit.hover,
    brief: {
      goal: '在起降点正上方 3 米的黄色光圈里稳定悬停 15 秒，机头不要偏。',
      ops: [
        '起飞后先升到 3 米，从光圈中心进入，不要从边上蹭进去。',
        '升降杆微调前后，副翼微调左右；飞机一有漂移趋势就反向轻推，停下来立刻回中。',
        '方向杆保持中位。机头偏了用很小的方向修正回来。',
        '不要盯着飞机看，盯着光圈和对面的参照物判断偏移。',
      ],
      score: '平均水平偏差 35 分、高度波动 25 分、最大偏差 15 分、机头偏转 15 分、修正频率 10 分。',
    },
  },
  eight: {
    id: 'eight', name: '水平 8 字', scene: 'training', kind: 'eight',
    desc: '沿黄线飞完 16 个航点', limit: CFG.limit.eight,
    brief: {
      goal: '沿黄色 8 字轨迹飞完 16 个航点，高度保持 3 米，单圈半径 3.5 米。',
      ops: [
        '从中心点出发，先向远处飞入左圈。',
        '转弯时副翼和方向一起给，提前打舵，不要等过了航点再转。',
        '升降杆只做小修正，别用升降杆去追高度。',
        '需要考核“机头朝前进方向”时，用右侧复选框打开，机头要跟着转弯走。',
      ],
      score: '完成度 20 分、轨迹偏差 30 分、高度波动 20 分、速度均匀度 15 分、机头朝向 15 分。',
    },
  },
  cityRoute: {
    id: 'cityRoute', name: '楼顶航线投送', scene: 'city', kind: 'route',
    desc: '沿街道飞 4 个航点，楼顶降落', limit: CFG.limit.route,
    brief: {
      goal: '沿街道飞完 4 个航点，最后降落在楼顶投放点。楼宇是障碍物，撞上会计入问题。',
      ops: [
        '起飞后先爬升到 10 米，沿街道中线飞，不要贴着楼体。',
        '第 4 个航点在楼顶上方 26 米，先对准投放点再下降。',
        '下降前收油门，垂直速度控制在 1.5 米/秒以内，落到投放点圆圈里。',
        '物流机惯性大，提前减速，不要到最后才收杆。',
      ],
      score: '完成度 30 分、偏离航线 25 分、高度保持 15 分、投放点偏差 20 分、接地速度 10 分。',
    },
  },
  mtnRoute: {
    id: 'mtnRoute', name: '林地航线投送', scene: 'mountain', kind: 'route',
    desc: '越过林地和山坡，降落投放点', limit: CFG.limit.route,
    brief: {
      goal: '沿航线飞越林地，最后降落在山坡上的投放点。树木和山体是障碍物。',
      ops: [
        '起飞后爬到 10 米以上，先看清前方地形起伏。',
        '离树冠太近会被记录为问题，贴着树梢飞没有意义，走航线。',
        '投放点在山坡上，下降前先对准，不要边下降边找点。',
        '落地前缓慢收油门，避免硬着陆。',
      ],
      score: '完成度 30 分、偏离航线 25 分、高度保持 15 分、投放点偏差 20 分、接地速度 10 分。',
    },
  },
};

// ================= 5. 三维基础 =================
const view = $('view');
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
view.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(55, 1, 0.1, 600);
scene.add(new THREE.HemisphereLight(0xffffff, 0x6b7f60, 1.15));
const sun = new THREE.DirectionalLight(0xffffff, 0.75);
sun.position.set(18, 30, 12); scene.add(sun);
// 补光：让背光面的楼体不至於全黑
const fill = new THREE.DirectionalLight(0xdfe9ff, 0.4);
fill.position.set(-16, 14, -12); scene.add(fill);

// ---------- 世界构建 ----------
function makeGround(color, size = 320) {
  const m = new THREE.Mesh(new THREE.PlaneGeometry(size, size), new THREE.MeshLambertMaterial({ color }));
  m.rotation.x = -Math.PI / 2; return m;
}
function padMesh(x, y, z, color, r = 1.2) {
  const g = new THREE.Group();
  const disc = new THREE.Mesh(new THREE.CircleGeometry(r, 44), new THREE.MeshBasicMaterial({ color }));
  disc.rotation.x = -Math.PI / 2; disc.position.set(0, 0.02, 0); g.add(disc);
  const ring = new THREE.Mesh(new THREE.RingGeometry(r * 0.72, r * 0.86, 44), new THREE.MeshBasicMaterial({ color: 0xffffff }));
  ring.rotation.x = -Math.PI / 2; ring.position.set(0, 0.03, 0); g.add(ring);
  g.position.set(x, y, z);
  return g;
}
function labelSprite(text, color = '#ffffff') {
  const c = document.createElement('canvas'); c.width = 128; c.height = 128;
  const g = c.getContext('2d');
  g.font = 'bold 84px sans-serif'; g.fillStyle = color; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(text, 64, 68);
  const tex = new THREE.CanvasTexture(c);
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false }));
  sp.scale.set(1.4, 1.4, 1); return sp;
}

// 训练场
function buildTraining() {
  const g = new THREE.Group();
  g.add(makeGround(0x6f9c55));
  const grid = new THREE.GridHelper(60, 60, 0x4d7a3a, 0x5e8b48); grid.position.y = 0.01; g.add(grid);
  g.add(padMesh(0, 0, 0, 0xe8a33c));

  // 悬停目标：3 米高光圈
  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.8, 0.04, 8, 48), new THREE.MeshBasicMaterial({ color: 0xffdd33 }));
  ring.rotation.x = Math.PI / 2; ring.position.y = 3; g.add(ring);
  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 3), new THREE.MeshBasicMaterial({ color: 0xffdd33, transparent: true, opacity: .5 }));
  pole.position.y = 1.5; g.add(pole);

  // 8 字轨迹
  const pts = [], gpts = [];
  for (let i = 0; i <= 240; i++) {
    const p = eightPoint(i / 240);
    pts.push(new THREE.Vector3(p.x, 3, p.z));
    gpts.push(new THREE.Vector3(p.x, 0.05, p.z));
  }
  g.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: 0xffdd33 })));
  g.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(gpts), new THREE.LineBasicMaterial({ color: 0xffffff })));
  for (const x of [-EIGHT_R, EIGHT_R]) {
    const p = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 2), new THREE.MeshLambertMaterial({ color: 0xd04040 }));
    p.position.set(x, 1, 0); g.add(p);
  }
  // 8 字航点球
  eightMarkers = eightCheckpoints.map(cp => {
    const m = new THREE.Mesh(new THREE.SphereGeometry(0.18, 12, 12), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: .5 }));
    m.position.set(cp.x, 3, cp.z); g.add(m); return m;
  });
  return { group: g, obstacles: [], surfaceAt: () => 0, mapBounds: { minX: -9, maxX: 9, minZ: -9, maxZ: 9 }, pad: { x: 0, y: 0, z: 0, r: 1.2 } };
}

// 城市：街道沿 z 轴，两侧楼宇，尽头一栋楼做楼顶投放
function buildCity() {
  const g = new THREE.Group();
  g.add(makeGround(0x4a5560, 400));
  const road = new THREE.Mesh(new THREE.PlaneGeometry(18, 220), new THREE.MeshLambertMaterial({ color: 0x333c46 }));
  road.rotation.x = -Math.PI / 2; road.position.set(0, 0.01, -90); g.add(road);
  // 道路中线
  for (let z = 6; z > -200; z -= 12) {
    const dash = new THREE.Mesh(new THREE.PlaneGeometry(0.35, 5), new THREE.MeshBasicMaterial({ color: 0xd8d2b0 }));
    dash.rotation.x = -Math.PI / 2; dash.position.set(0, 0.02, z); g.add(dash);
  }
  g.add(padMesh(0, 0, 0, 0xe8a33c, 1.4));

  const obstacles = [];
  const palette = [0x6d7c8c, 0x7d8a97, 0x5f6f80, 0x8a94a0];
  const addBox = (x, z, w, d, h, ci) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshLambertMaterial({ color: palette[ci % palette.length], emissive: 0x0e151d }));
    m.position.set(x, h / 2, z); g.add(m);
    obstacles.push({ type: 'box', x, z, w, d, h });
  };
  for (let i = 0; i < 4; i++) {
    const z = -16 - i * 22;
    addBox(-17, z, 16, 13, 11 + i * 3, i);
    addBox(17, z, 16, 13, 9 + i * 4, i + 2);
  }
  // 投放楼
  const tower = { x: 0, z: -98, w: 18, d: 18, h: 18 };
  addBox(tower.x, tower.z, tower.w, tower.d, tower.h, 1);
  g.add(padMesh(tower.x, tower.h + 0.02, tower.z, 0x3fb950, 1.6));

  const route = {
    waypoints: [
      { x: 0, y: 10, z: -16, r: 4 },
      { x: 0, y: 10, z: -48, r: 4 },
      { x: 0, y: 12, z: -76, r: 4 },
      { x: 0, y: 26, z: -98, r: 3.5 },
    ],
    pad: { x: 0, y: 18, z: -98, r: 1.6 },
  };
  return {
    group: g, obstacles, route,
    surfaceAt: (x, z) => {
      for (const o of obstacles) if (Math.abs(x - o.x) <= o.w / 2 && Math.abs(z - o.z) <= o.d / 2) return o.h;
      return 0;
    },
    mapBounds: { minX: -30, maxX: 30, minZ: -112, maxZ: 12 },
    pad: { x: 0, y: 0, z: 0, r: 1.4 },
  };
}

// 山区：起伏地形 + 树木
const mtnH = (x, z) => {
  const a = 7 * (1 - Math.cos(x / 26)) * 0.5;
  const b = 5 * (1 - Math.cos(z / 30)) * 0.5;
  const c = 2.2 * Math.sin(x / 34) * Math.sin(z / 40);
  const d = Math.max(0, 3.5 * Math.sin((x - 6) / 18) * Math.sin((z + 40) / 26));
  return Math.max(0, a + b + c + d);
};
function buildMountain() {
  const g = new THREE.Group();
  const geo = new THREE.PlaneGeometry(260, 260, 100, 100);
  geo.rotateX(-Math.PI / 2);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i);
    pos.setY(i, mtnH(x, z));
  }
  geo.computeVertexNormals();
  const terrain = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ color: 0x5c7f45, flatShading: true }));
  g.add(terrain);
  g.add(padMesh(0, mtnH(0, 0) + 0.02, 0, 0xe8a33c, 1.4));

  // 树（确定性伪随机，保证每次一样）
  let seed = 20261203;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const obstacles = [];
  const trunkMat = new THREE.MeshLambertMaterial({ color: 0x5a4632 });
  const leafMat = new THREE.MeshLambertMaterial({ color: 0x2f6b34 });
  const path = [{ x: 0, z: 0 }, { x: 0, z: -20 }, { x: 0, z: -45 }, { x: 6, z: -60 }, { x: 14, z: -76 }];
  const distToPath = (x, z) => Math.min(...path.map((p, i) => i ? segDist2D(x, z, path[i - 1].x, path[i - 1].z, p.x, p.z) : Math.hypot(x - path[0].x, z - path[0].z)));
  let n = 0, guard = 0;
  while (n < 90 && guard++ < 4000) {
    const x = (rnd() - 0.5) * 190, z = (rnd() - 0.5) * 190;
    if (Math.hypot(x, z) < 8) continue;
    if (distToPath(x, z) < 7) continue;
    const h = mtnH(x, z), th = 4 + rnd() * 4;
    const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.3, th * 0.55, 6), trunkMat);
    trunk.position.set(x, h + th * 0.27, z); g.add(trunk);
    const crown = new THREE.Mesh(new THREE.ConeGeometry(1.3, th, 8), leafMat);
    crown.position.set(x, h + th * 0.72, z); g.add(crown);
    obstacles.push({ type: 'tree', x, z, r: 1.2, h: h + th });
    n++;
  }

  const padX = 14, padZ = -76;
  const padY = mtnH(padX, padZ);
  g.add(padMesh(padX, padY + 0.02, padZ, 0x3fb950, 1.6));
  const route = {
    waypoints: [
      { x: 0, y: 10, z: -12, r: 4 },
      { x: 0, y: 12, z: -40, r: 4 },
      { x: 6, y: 12, z: -60, r: 4 },
      { x: padX, y: padY + 12, z: padZ, r: 3.5 },
    ],
    pad: { x: padX, y: padY, z: padZ, r: 1.6 },
  };
  return { group: g, obstacles, route, surfaceAt: (x, z) => mtnH(x, z), mapBounds: { minX: -26, maxX: 30, minZ: -96, maxZ: 16 }, pad: { x: 0, y: 0, z: 0, r: 1.4 } };
}

const WORLD_BUILDERS = { training: buildTraining, city: buildCity, mountain: buildMountain };
const worldCache = {};

const EIGHT_R = 3.5;
function eightPoint(t) {
  const R = EIGHT_R;
  if (t <= 0.5) { const th = -t * 2 * 2 * Math.PI; return { x: -R + R * Math.cos(th), z: R * Math.sin(th) }; }
  const ph = Math.PI + (t - 0.5) * 2 * 2 * Math.PI; return { x: R + R * Math.cos(ph), z: R * Math.sin(ph) };
}
const eightCheckpoints = Array.from({ length: 16 }, (_, i) => ({ ...eightPoint((i + 1) / 16), idx: i + 1 }));
function eightCrossError(x, z) {
  const dl = Math.abs(Math.hypot(x + EIGHT_R, z) - EIGHT_R);
  const dr = Math.abs(Math.hypot(x - EIGHT_R, z) - EIGHT_R);
  return Math.min(dl, dr);
}
function segDist2D(px, pz, ax, az, bx, bz) {
  const dx = bx - ax, dz = bz - az;
  const L = dx * dx + dz * dz;
  let t = L > 0 ? ((px - ax) * dx + (pz - az) * dz) / L : 0;
  t = clamp(t, 0, 1);
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}

// 8 字航点球
let eightMarkers = [];

// ---------- 无人机模型 ----------
let droneModel = null, rotors = [];
function buildDroneModel(id) {
  const D = DRONES[id];
  const g = new THREE.Group();
  const s = D.size;
  const bodyMat = new THREE.MeshLambertMaterial({ color: D.body });
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.28 * s, 0.1 * s, 0.38 * s), bodyMat);
  g.add(body);
  const nose = new THREE.Mesh(new THREE.BoxGeometry(0.13 * s, 0.07 * s, 0.1 * s), new THREE.MeshLambertMaterial({ color: 0xe03b3b }));
  nose.position.set(0, 0.02 * s, -0.24 * s); g.add(nose);
  const armMat = new THREE.MeshLambertMaterial({ color: 0x222222 });
  rotors = [];
  for (const [sx, sz] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
    const arm = new THREE.Mesh(new THREE.BoxGeometry(0.04 * s, 0.03 * s, 0.52 * s), armMat);
    arm.position.set(sx * 0.18 * s, 0, sz * 0.18 * s); arm.rotation.y = Math.atan2(sx, sz); g.add(arm);
    const rotor = new THREE.Mesh(new THREE.CylinderGeometry(0.15 * s, 0.15 * s, 0.01 * s, 18),
      new THREE.MeshBasicMaterial({ color: sz < 0 ? 0xff6b6b : 0xbfd4e6, transparent: true, opacity: .65 }));
    rotor.position.set(sx * 0.36 * s, 0.06 * s, sz * 0.36 * s); g.add(rotor); rotors.push(rotor);
    if (id === 'trainer') {   // 训练机带桨叶保护圈
      const guard = new THREE.Mesh(new THREE.TorusGeometry(0.18 * s, 0.012 * s, 6, 20), new THREE.MeshLambertMaterial({ color: 0xdddddd }));
      guard.rotation.x = Math.PI / 2; guard.position.copy(rotor.position); g.add(guard);
    }
  }
  if (D.gimbal) {
    const gim = new THREE.Mesh(new THREE.SphereGeometry(0.06 * s, 12, 10), new THREE.MeshLambertMaterial({ color: 0x222a33 }));
    gim.position.set(0, -0.08 * s, -0.12 * s); g.add(gim);
  }
  if (D.cargo) {
    const box = new THREE.Mesh(new THREE.BoxGeometry(0.24 * s, 0.18 * s, 0.24 * s), new THREE.MeshLambertMaterial({ color: 0xb8862f }));
    box.position.set(0, -0.14 * s, 0.02); g.add(box);
    const strap = new THREE.Mesh(new THREE.BoxGeometry(0.26 * s, 0.03 * s, 0.04 * s), new THREE.MeshLambertMaterial({ color: 0x2b2b2b }));
    strap.position.copy(box.position); g.add(strap);
  }
  return g;
}

const shadow = new THREE.Mesh(new THREE.CircleGeometry(0.4, 24), new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: .25 }));
shadow.rotation.x = -Math.PI / 2; scene.add(shadow);

// ---------- 视角 ----------
const CAM_NAMES = ['飞手视角', '跟随视角', '俯视'];
let camMode = 0;
function cycleCamera() { camMode = (camMode + 1) % 3; $('camName').textContent = CAM_NAMES[camMode]; }
function updateCamera() {
  const p = S.pos;
  if (camMode === 0) {
    camera.position.set(0, Math.max(1.7, surfaceAt(0, 18) + 1.7), 18);
    camera.lookAt(p.x * 0.55, Math.max(1.5, p.y * 0.85), p.z * 0.75);
  } else if (camMode === 1) {
    const fx = -Math.sin(S.yaw), fz = -Math.cos(S.yaw);
    camera.position.lerp(new THREE.Vector3(p.x - fx * 4.5, p.y + 1.9, p.z - fz * 4.5), 0.12);
    camera.lookAt(p.x, p.y, p.z);
  } else {
    camera.position.set(p.x * 0.4 + 0.01, p.y + 26, p.z * 0.4 + 12);
    camera.lookAt(p.x * 0.4, 0, p.z * 0.4 - 6);
  }
}
function resize() {
  const w = view.clientWidth, h = view.clientHeight;
  renderer.setSize(w, h); camera.aspect = w / h; camera.updateProjectionMatrix();
}
addEventListener('resize', resize);

// ================= 6. 当前场景 / 机型 =================
let curSceneId = 'training';
let curDroneId = 'trainer';
let world = null;          // 当前世界（group, obstacles, surfaceAt, route, mapBounds, pad）
let routeMeshes = [];

function sceneDef() { return SCENES[curSceneId]; }
function droneDef() { return DRONES[curDroneId]; }
function surfaceAt(x, z) { return world ? world.surfaceAt(x, z) : 0; }

function applyScene(id) {
  if (!WORLD_BUILDERS[SCENES[id].world]) return;
  // 隐藏其它世界
  Object.values(worldCache).forEach(w => { w.group.visible = false; });
  if (!worldCache[id]) {
    const w = WORLD_BUILDERS[SCENES[id].world]();
    scene.add(w.group);
    worldCache[id] = w;
  }
  world = worldCache[id];
  world.group.visible = true;
  scene.background = new THREE.Color(id === 'city' ? 0xb6c6d4 : id === 'mountain' ? 0xcfe3ee : 0x9cc7e8);
  scene.fog = new THREE.Fog(scene.background.getHex(), id === 'city' ? 70 : 55, id === 'city' ? 220 : 180);
  buildRouteVisuals();
}

function clearRouteVisuals() {
  routeMeshes.forEach(m => scene.remove(m));
  routeMeshes = [];
}
function buildRouteVisuals() {
  clearRouteVisuals();
  const R = world.route;
  if (!R) return;
  // 地面航线
  const pts = [new THREE.Vector3(0, 0.06, 0)].concat(R.waypoints.map(w => new THREE.Vector3(w.x, 0.06, w.z)));
  const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineDashedMaterial({ color: 0xffdd33, dashSize: 1.6, gapSize: 1.1 }));
  line.computeLineDistances(); scene.add(line); routeMeshes.push(line);
  // 空中航线
  const air = [new THREE.Vector3(0, 8, 0)].concat(R.waypoints.map(w => new THREE.Vector3(w.x, w.y, w.z)));
  const line2 = new THREE.Line(new THREE.BufferGeometry().setFromPoints(air), new THREE.LineBasicMaterial({ color: 0xffdd33, transparent: true, opacity: .55 }));
  scene.add(line2); routeMeshes.push(line2);
  // 航点柱 + 编号
  R.waypoints.forEach((w, i) => {
    const pillar = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, w.y, 6), new THREE.MeshBasicMaterial({ color: 0xffdd33, transparent: true, opacity: .35 }));
    pillar.position.set(w.x, w.y / 2, w.z); scene.add(pillar); routeMeshes.push(pillar);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.9, 0.05, 8, 32), new THREE.MeshBasicMaterial({ color: 0xffdd33 }));
    ring.rotation.x = Math.PI / 2; ring.position.set(w.x, w.y, w.z); scene.add(ring); routeMeshes.push(ring);
    const sp = labelSprite(String(i + 1), '#ffe066');
    sp.position.set(w.x, w.y + 1.6, w.z); scene.add(sp); routeMeshes.push(sp);
  });
  // 投放点光柱
  const padY = R.pad.y;
  const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.12, 10, 8), new THREE.MeshBasicMaterial({ color: 0x3fb950, transparent: true, opacity: .5 }));
  beam.position.set(R.pad.x, padY + 5, R.pad.z); scene.add(beam); routeMeshes.push(beam);
}

function applyDrone(id) {
  if (droneModel) scene.remove(droneModel);
  droneModel = buildDroneModel(id);
  scene.add(droneModel);
}

// ================= 7. 输入 =================
const DEFAULT_MAP = {
  throttle: { axis: 2, inv: false, kind: 'throttle', lo: -1, hi: 1 },
  yaw:      { axis: 3, inv: false, kind: 'center', c: 0, min: -1, max: 1 },
  pitch:    { axis: 1, inv: true,  kind: 'center', c: 0, min: -1, max: 1 },
  roll:     { axis: 0, inv: false, kind: 'center', c: 0, min: -1, max: 1 },
};
const MAP_KEY = 'droneSim.padMap.v1';
let padMap = loadMap();
function loadMap() {
  try { const m = JSON.parse(localStorage.getItem(MAP_KEY)); if (m && m.throttle) return m; } catch (e) {}
  return JSON.parse(JSON.stringify(DEFAULT_MAP));
}
function saveMap() { try { localStorage.setItem(MAP_KEY, JSON.stringify(padMap)); } catch (e) {} }

const keys = {};
addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;
  keys[e.code] = true;
  if (e.code === 'KeyR') resetDrone();
  if (e.code === 'KeyC') cycleCamera();
  if (e.code.startsWith('Arrow')) e.preventDefault();
});
addEventListener('keyup', e => { keys[e.code] = false; });

let kbThrottle = 0;
let debugInput = null;
function getPad() {
  const pads = navigator.getGamepads ? navigator.getGamepads() : [];
  for (const p of pads) if (p && p.connected && p.axes.length >= 4) return p;
  return null;
}
function normAxis(raw, m) {
  if (m.kind === 'throttle') {
    const span = (m.hi - m.lo) || 1;
    return clamp((raw - m.lo) / span, 0, 1);
  }
  let v = raw >= m.c ? (raw - m.c) / ((m.max - m.c) || 1) : (raw - m.c) / ((m.c - m.min) || 1);
  v = clamp(v, -1, 1);
  if (m.inv) v = -v;
  if (Math.abs(v) < CFG.deadband) v = 0;
  return v;
}
function readInput(dt = 1 / 60) {
  if (debugInput) return { ...debugInput, source: '测试注入' };
  const pad = getPad();
  if (pad) {
    const a = pad.axes;
    let thr = normAxis(a[padMap.throttle.axis] ?? 0, padMap.throttle);
    if (padMap.throttle.inv) thr = 1 - thr;
    return {
      throttle: thr,
      yaw: normAxis(a[padMap.yaw.axis] ?? 0, padMap.yaw),
      pitch: normAxis(a[padMap.pitch.axis] ?? 0, padMap.pitch),
      roll: normAxis(a[padMap.roll.axis] ?? 0, padMap.roll),
      source: '手柄', pad,
    };
  }
  const k = c => keys[c] ? 1 : 0;
  // 按时间积分，保证 30 帧和 60 帧手感一致
  kbThrottle = clamp(kbThrottle + (k('KeyW') - k('KeyS')) * 1.8 * dt - kbThrottle * 4.2 * dt, -0.45, 0.45);
  return {
    throttle: CFG.hoverThrottle + kbThrottle,
    yaw: k('KeyD') - k('KeyA'),
    pitch: k('ArrowUp') - k('ArrowDown'),
    roll: k('ArrowRight') - k('ArrowLeft'),
    source: '键盘',
  };
}

// ================= 8. 飞行物理 =================
const S = {
  pos: new THREE.Vector3(), vel: new THREE.Vector3(), prev: new THREE.Vector3(),
  yaw: 0, pitch: 0, roll: 0, yawRate: 0, thrust: CFG.g,
  landed: true, crashed: false, touchdownVy: 0,
};
let windT = 0;
function resetDrone() {
  S.pos.set(0, surfaceAt(0, 0) + 0.02, 0);
  S.prev.copy(S.pos);
  S.vel.set(0, 0, 0); S.yaw = 0; S.pitch = 0; S.roll = 0; S.yawRate = 0;
  S.thrust = CFG.g; S.landed = true; S.crashed = false; S.touchdownVy = 0;
  kbThrottle = 0;
}

function physics(inp, dt) {
  const D = droneDef();
  const k = Math.min(1, dt * D.attResponse);
  S.pitch += (inp.pitch * D.maxTilt - S.pitch) * k;
  S.roll += (inp.roll * D.maxTilt - S.roll) * k;
  S.yawRate += (-inp.yaw * D.maxYawRate - S.yawRate) * k;

  const thrTarget = CFG.g * clamp(inp.throttle, 0, 1) / CFG.hoverThrottle;
  const lag = Math.min(1, dt / Math.max(0.01, D.thrustLag));
  S.thrust += (thrTarget - S.thrust) * lag;
  const T = S.thrust;

  const fx = -Math.sin(S.yaw), fz = -Math.cos(S.yaw);
  const rx = Math.cos(S.yaw), rz = -Math.sin(S.yaw);
  const aF = T * Math.sin(S.pitch), aR = T * Math.sin(S.roll);
  let ax = fx * aF + rx * aR - D.dragH * S.vel.x;
  let az = fz * aF + rz * aR - D.dragH * S.vel.z;
  let ay = T * Math.cos(S.pitch) * Math.cos(S.roll) - CFG.g - D.dragV * S.vel.y;

  if ($('chkWind').checked && !S.landed) {
    windT += dt;
    ax += D.windGain * (0.9 * Math.sin(windT * 0.7) + 0.5 * Math.sin(windT * 2.3 + 1));
    az += D.windGain * (0.6 * Math.sin(windT * 0.5 + 2) + 0.4 * Math.sin(windT * 1.9));
  }

  S.prev.copy(S.pos);
  S.vel.x += ax * dt; S.vel.y += ay * dt; S.vel.z += az * dt;
  S.pos.addScaledVector(S.vel, dt);
  S.yaw = wrapAngle(S.yaw + S.yawRate * dt);
  collide();
}

// 与地形 / 建筑 / 树碰撞
function collide() {
  const p = S.pos;
  const surf = surfaceAt(p.x, p.z);
  if (p.y <= surf + 0.12) {
    if (p.y < surf - 0.45) {                       // 从侧面撞进建筑/山体
      p.copy(S.prev); S.vel.multiplyScalar(-0.2);
      registerCrash('撞到障碍物');
      return;
    }
    // 油门明显高于悬停位就是想起飞，不能让接地判定把它按回地面
    if (S.thrust > CFG.g * 1.03 && S.vel.y > -0.2) {
      p.y = surf + 0.121; S.landed = false;
      return;
    }
    const vy = S.vel.y;
    if (!S.landed) { S.touchdownVy = -vy; onTouchdown(); }
    p.y = surf; S.vel.set(0, 0, 0); S.landed = true;
  } else if (S.landed) S.landed = false;

  // 树：圆柱障碍
  for (const o of world.obstacles) {
    if (o.type !== 'tree') continue;
    if (Math.hypot(p.x - o.x, p.z - o.z) < o.r + 0.25 && p.y < o.h) {
      p.copy(S.prev); S.vel.multiplyScalar(-0.25);
      registerCrash('撞到树木');
      return;
    }
  }
}

let crashCool = -9;
function registerCrash(why) {
  const t = T.t;
  if (t - crashCool < 1.5) return;
  crashCool = t;
  T.crashes++;
  evFire('collision', 'bad', why, '第 ' + T.crashes + ' 次碰撞，位置 ' + fmt(S.pos.x, 1) + ' / ' + fmt(S.pos.z, 1), t, true);
}

function onTouchdown() {
  const vy = Math.abs(S.touchdownVy || 0);
  if (vy > THRESH.hardLand) {
    evFire('hard', 'bad', '降落速度过快', '接地垂直速度 ' + fmt(vy, 1) + ' 米/秒', T.t, true);
  }
  if (vy > 3.5) T.crashes++;      // 更大速度接地按坠机计，直接扣分
  if (T.task && TASKS[T.task].kind === 'route') {
    T.landVy = vy;
    T.landX = S.pos.x; T.landZ = S.pos.z; T.landedAt = T.t;
  }
}

// ================= 9. 问题事件 =================
const EV = { list: [], cool: {}, rollHist: [], spdHist: [], headingBad: 0, acc: 0 };
function evReset() { EV.list = []; EV.cool = {}; EV.rollHist = []; EV.spdHist = []; EV.headingBad = 0; EV.acc = 0; }
function evFire(code, level, title, detail, t, noCool) {
  if (t === undefined) t = T.t;
  const last = EV.cool[code];
  if (!noCool && last !== undefined && t - last < 2.5) return;
  EV.cool[code] = t;
  EV.list.push({ t: +t.toFixed(2), code, level, title, detail, x: S.pos.x, y: S.pos.y, z: S.pos.z });
  setWarn(title + (detail ? '：' + detail : ''), level === 'mid');
}

function distToBox(p, o) {
  const inside = Math.abs(p.x - o.x) <= o.w / 2 && Math.abs(p.z - o.z) <= o.d / 2;
  if (inside) return p.y > o.h - 0.3 ? Infinity : 0;   // 楼顶上方不算贴边；钻进楼体算 0
  const dx = Math.max(Math.abs(p.x - o.x) - o.w / 2, 0);
  const dz = Math.max(Math.abs(p.z - o.z) - o.d / 2, 0);
  return Math.hypot(dx, dz);
}
function distToTree(p, o) {
  if (p.y > o.h) return Infinity;   // 从树顶上方飞过不算贴边
  const dh = Math.hypot(p.x - o.x, p.z - o.z) - o.r;
  return Math.max(dh, 0);
}
function nearestObstacle(p) {
  if (!world || !world.obstacles.length) return null;
  let best = Infinity;
  for (const o of world.obstacles) best = Math.min(best, o.type === 'tree' ? distToTree(p, o) : distToBox(p, o));
  return best;
}

function evTick(inp, dt, ctx) {
  EV.acc += dt;
  if (EV.acc < 0.05) return;      // 事件检测 20 Hz，不需要每个物理子步都跑
  EV.acc = 0;
  const t = T.t;
  const D = droneDef();

  // 副翼来回修正
  EV.rollHist.push({ t, v: inp.roll });
  while (EV.rollHist.length && t - EV.rollHist[0].t > 1.2) EV.rollHist.shift();
  let rev = 0, last = 0;
  for (const h of EV.rollHist) {
    if (Math.abs(h.v) < 0.15) continue;
    const s = Math.sign(h.v);
    if (last && s !== last) rev++;
    last = s;
  }
  if (rev >= THRESH.overcorrect) evFire('overcorrect', 'mid', '修正过量', '副翼在 1.2 秒内反向 ' + rev + ' 次');

  if (ctx.alt > THRESH.altDropMinAlt && S.vel.y < THRESH.altDrop) {
    evFire('altdrop', 'bad', '高度骤降', '垂直速度 ' + fmt(S.vel.y, 1) + ' 米/秒');
  }
  if (ctx.offRoute !== null && ctx.offRoute !== undefined) {
    if (ctx.offRoute > THRESH.offRouteBad) evFire('offroute', 'bad', '偏离航线', '偏离 ' + fmt(ctx.offRoute, 1) + ' 米');
    else if (ctx.offRoute > THRESH.offRouteWarn) evFire('offroute2', 'mid', '航线开始偏了', '偏离 ' + fmt(ctx.offRoute, 1) + ' 米');
  }
  const do_ = nearestObstacle(S.pos);
  if (do_ !== null && do_ < THRESH.obstacleNear) {
    evFire('obstacle', 'mid', '离障碍物过近', '最近 ' + fmt(do_, 1) + ' 米');
  }
  if (ctx.headingErr !== null && ctx.headingErr !== undefined && ctx.speed > THRESH.headingSpeed && ctx.headingErr > THRESH.headingErr) {
    EV.headingBad += dt;
    if (EV.headingBad > 1.2) evFire('heading', 'mid', '机头方向不对', '机头与航向差 ' + Math.round(ctx.headingErr) + '°');
  } else EV.headingBad = 0;

  EV.spdHist.push(ctx.speed);
  if (EV.spdHist.length > 60) EV.spdHist.shift();
  if (EV.spdHist.length >= 30) {
    const m = mean(EV.spdHist);
    if (m > 1 && std(EV.spdHist) / m > THRESH.speedJitter) {
      evFire('jitter', 'mid', '速度忽快忽慢', '最近 2 秒速度波动 ' + Math.round(std(EV.spdHist) / m * 100) + '%');
    }
  }
  if (D.cargo && ctx.speed > THRESH.sharpTurnSpeed && Math.abs(S.yawRate) > THRESH.sharpTurnYaw) {
    evFire('sharpturn', 'mid', '物流机转弯过急', fmt(ctx.speed, 1) + ' 米/秒 时方向打得太猛');
  }
  if (ctx.horiz !== undefined && ctx.horiz > THRESH.hoverDrift) {
    evFire('hoverdrift', 'mid', '定点偏移', '偏离定点 ' + fmt(ctx.horiz, 1) + ' 米');
  }
}

// ================= 10. 科目状态机 =================
const T = {
  task: null, phase: 'prep', t: 0, evalStart: 0, log: [], cpIndex: 0, wpIndex: 0,
  crashes: 0, recordAcc: 0, startYaw: 0, limit: 0, landedAt: 0, landVy: 0, landX: 0, landZ: 0, altTarget: 0,
};
let lastResult = null;
const attempts = {};   // key: scene/task/drone → [分数]

function taskKey() { return `${curSceneId}/${T.task}/${curDroneId}`; }

function startTask(id) {
  const task = TASKS[id];
  if (!task) return;
  if (task.scene !== curSceneId) switchScene(task.scene, true);
  T.task = id; T.phase = 'prep'; T.t = 0; T.evalStart = 0; T.log = []; T.cpIndex = 0; T.wpIndex = 0;
  T.crashes = 0; T.recordAcc = 0; T.limit = task.limit; T.landedAt = 0; T.landVy = 0;
  crashCool = -9;
  evReset();
  resetDrone();
  $('resultBox').style.display = 'none';
  $('aiBox').style.display = 'none';
  $('lblHeading').style.display = task.kind === 'eight' ? '' : 'none';
  $('hudTask').textContent = task.name;
  setWarn('');
  setPrompt(task.brief.goal);
  if (task.kind === 'route') {
    T.wpIndex = 0;
    setPrompt('起飞，飞向 1 号航点（' + world.route.waypoints[0].y.toFixed(0) + ' 米高）');
  }
}

function promptRoute(i) {
  const w = world.route.waypoints[i];
  if (!w) return;
  setPrompt(`飞向 ${i + 1} 号航点 · 高度 ${w.y.toFixed(0)} 米 · 还差 ${Math.max(0, Math.round(Math.hypot(w.x - S.pos.x, w.z - S.pos.z)))} 米`);
}

function routeOff() {
  const R = world.route;
  if (!R) return null;
  if (T.phase === 'land') {
    return Math.hypot(S.pos.x - R.pad.x, S.pos.z - R.pad.z);
  }
  const i = Math.min(T.wpIndex, R.waypoints.length - 1);
  const a = i === 0 ? { x: 0, z: 0 } : R.waypoints[i - 1];
  const b = R.waypoints[i];
  return segDist2D(S.pos.x, S.pos.z, a.x, a.z, b.x, b.z);   // 水平偏离，高度另有评分项
}
function routeAltTarget() {
  const R = world.route;
  if (T.phase === 'land') return R.pad.y + 0.5;
  const i = Math.min(T.wpIndex, R.waypoints.length - 1);
  return R.waypoints[i].y;
}

function taskStep(inp, dt) {
  T.t += dt;
  const task = TASKS[T.task];
  if (!task) { setPrompt('按右侧顺序选场景、机型和科目，然后开始飞行'); return; }
  if (T.phase === 'done') return;
  if (T.t > T.limit) { finishTask('超时'); return; }

  const p = S.pos;
  const speed = Math.hypot(S.vel.x, S.vel.z);
  const alt = p.y - surfaceAt(p.x, p.z);
  const velYaw = speed > 0.5 ? Math.atan2(-S.vel.x, -S.vel.z) : null;
  const headingErr = velYaw !== null ? Math.abs(deg(wrapAngle(S.yaw - velYaw))) : null;

  if (task.kind === 'hover') {
    const horiz = Math.hypot(p.x, p.z), dAlt = p.y - 3;
    if (T.phase === 'prep') {
      setPrompt(`起飞，升到 3 米，从光圈正中进入（当前高度 ${fmt(p.y, 1)} 米）`);
      if (horiz < 0.8 && Math.abs(dAlt) < 0.5) { T.phase = 'eval'; T.evalStart = T.t; T.startYaw = S.yaw; }
    } else {
      const left = Math.max(0, 15 - (T.t - T.evalStart));
      setPrompt(`保持悬停，别动机头 · 剩余 ${left.toFixed(1)} 秒`);
      record(inp, dt, { horiz, dAlt, yawDrift: deg(Math.abs(wrapAngle(S.yaw - T.startYaw))) });
      evTick(inp, dt, { alt, speed, headingErr, horiz, offRoute: null });
      if (left <= 0) finishTask('完成');
    }
    return;
  }

  if (task.kind === 'eight') {
    if (T.phase === 'prep') {
      setPrompt('起飞到 3 米，从中心点向远处飞入左圈');
      if (Math.hypot(p.x, p.z) < 1.5 && Math.abs(p.y - 3) < 1 && S.vel.z < -0.3) { T.phase = 'eval'; T.evalStart = T.t; T.cpIndex = 0; }
      return;
    }
    const cp = eightCheckpoints[Math.min(T.cpIndex, eightCheckpoints.length - 1)];
    if (T.cpIndex < eightMarkers.length && Math.hypot(p.x - cp.x, p.z - cp.z) < 1.8) {
      if (eightMarkers[T.cpIndex]) { eightMarkers[T.cpIndex].material.color.set(0x3fb950); eightMarkers[T.cpIndex].material.opacity = 1; }
      T.cpIndex++;
      if (eightMarkers[T.cpIndex]) { eightMarkers[T.cpIndex].material.color.set(0xffdd33); eightMarkers[T.cpIndex].material.opacity = 1; }
    }
    const el = T.t - T.evalStart;
    setPrompt(`沿黄线飞 8 字 · 航点 ${T.cpIndex}/16 · ${el.toFixed(0)} 秒`);
    record(inp, dt, { cross: eightCrossError(p.x, p.z), dAlt: p.y - 3, spd: speed, headingErr });
    evTick(inp, dt, { alt, speed, headingErr, offRoute: null });
    if (T.cpIndex >= eightCheckpoints.length || el > T.limit) finishTask(T.cpIndex >= eightCheckpoints.length ? '完成' : '超时');
    return;
  }

  // ---- 航线投送 ----
  const R = world.route;
  const wps = R.waypoints;
  if (T.phase === 'prep' || T.phase === 'route') {
    const wp = wps[T.wpIndex];
    if (wp) {
      const d = Math.hypot(p.x - wp.x, p.y - wp.y, p.z - wp.z);
      if (d < (wp.r || 3.5)) {
        T.wpIndex++;
        if (T.wpIndex >= wps.length) {
          T.phase = 'land';
          setPrompt('已到投放点上空：对准绿色光柱，缓慢下降，垂直速度 1.5 米/秒以内');
        } else {
          promptRoute(T.wpIndex);
        }
      } else if (Math.floor(T.t * 2) % 2 === 0) promptRoute(T.wpIndex);
    }
    if (T.phase === 'prep' && T.wpIndex > 0) T.phase = 'route';
  } else if (T.phase === 'land') {
    const dPad = Math.hypot(p.x - R.pad.x, p.z - R.pad.z);
    setPrompt(`下降落到投放点 · 偏差 ${fmt(dPad, 1)} 米 · 垂直速度 ${fmt(Math.abs(S.vel.y), 1)} 米/秒`);
    if (S.landed) { finishTask(dPad <= R.pad.r + 1.2 ? '降落在投放点' : '降落在投放点外'); return; }
  }

  const off = routeOff();
  const tgtAlt = routeAltTarget();
  const cruise = T.wpIndex > 0 && T.phase !== 'land';
  record(inp, dt, { offRoute: off, dAlt: cruise ? p.y - tgtAlt : null, spd: speed, headingErr, cruise: cruise ? 1 : 0 });
  evTick(inp, dt, { alt, speed, headingErr, offRoute: off });
}

function record(inp, dt, extra) {
  T.recordAcc += dt;
  if (T.recordAcc < 1 / CFG.recordHz) return;
  T.recordAcc = 0;
  T.log.push({
    t: +(T.t - T.evalStart).toFixed(3), x: +S.pos.x.toFixed(3), y: +S.pos.y.toFixed(3), z: +S.pos.z.toFixed(3),
    vx: +S.vel.x.toFixed(3), vy: +S.vel.y.toFixed(3), vz: +S.vel.z.toFixed(3),
    yaw: +deg(S.yaw).toFixed(1), thr: +inp.throttle.toFixed(3),
    sYaw: +inp.yaw.toFixed(3), sPitch: +inp.pitch.toFixed(3), sRoll: +inp.roll.toFixed(3),
    ...extra,
  });
}

// ================= 11. 评分 =================
function countReversals(arr, thresh = 0.08) {
  let last = 0, n = 0;
  for (const v of arr) { if (Math.abs(v) < thresh) continue; const s = Math.sign(v); if (last && s !== last) n++; last = s; }
  return n;
}
function lin(v, good, bad, pts, higherBetter) {
  if (v === undefined || v === null || isNaN(v)) v = higherBetter ? bad : bad;
  if (higherBetter) return pts * clamp((v - bad) / (good - bad), 0, 1);
  return pts * clamp((bad - v) / (bad - good), 0, 1);
}

function evaluate(taskId, log, crashes, events) {
  const task = TASKS[taskId];
  const dur = log.length ? log[log.length - 1].t : T.t;
  // 没进入考核（例如一直没飞到光圈/还没起飞），没有数据就不要给满分
  if (!log.length) {
    return {
      task: taskId, scene: curSceneId, drone: curDroneId, key: taskKey(),
      score: 0, items: [], metrics: { duration: dur, crashes }, events, eventPenalty: 0,
      diagnostics: [{ level: 'bad', text: '没有采集到飞行数据，科目未开始', tip: '先按提示完成起飞（悬停要进光圈、8 字要从中心点出发、航线要过第 1 个航点）。' }],
    };
  }
  const m = { duration: dur, crashes };
  const alts = log.map(r => r.y);
  m.altStd = std(alts); m.altMean = mean(alts);
  const per10 = dur > 0 ? 10 / dur : 0;
  m.revPitch = countReversals(log.map(r => r.sPitch)) * per10;
  m.revRoll = countReversals(log.map(r => r.sRoll)) * per10;
  m.revThr = countReversals(log.map(r => r.thr - CFG.hoverThrottle), 0.05) * per10;
  m.reversals = m.revPitch + m.revRoll;

  if (task.kind === 'hover') {
    const h = log.map(r => r.horiz);
    m.avgHoriz = mean(h); m.maxHoriz = Math.max(0, ...h);
    m.yawDrift = Math.max(0, ...log.map(r => r.yawDrift));
    m.biasX = mean(log.map(r => r.x)); m.biasZ = mean(log.map(r => r.z));
  } else if (task.kind === 'eight') {
    m.completion = T.cpIndex / eightCheckpoints.length * 100;
    m.avgCross = mean(log.map(r => r.cross)); m.maxCross = Math.max(0, ...log.map(r => r.cross));
    const sp = log.map(r => r.spd).filter(v => v > 0.3);
    m.speedMean = mean(sp); m.speedCV = m.speedMean ? std(sp) / m.speedMean : 1;
    const he = log.map(r => r.headingErr).filter(v => v !== null && v !== undefined);
    m.headingErr = he.length ? mean(he) : 90;
    m.crossLeft = mean(log.filter(r => r.x < 0).map(r => r.cross));
    m.crossRight = mean(log.filter(r => r.x >= 0).map(r => r.cross));
  } else {
    const cruiseLog = log.filter(r => r.cruise);
    if (cruiseLog.length > 2) m.altStd = std(cruiseLog.map(r => r.y));
    const wps = world.route.waypoints;
    const landed = T.landedAt > 0;
    const pad = world.route.pad;
    const onPad = landed && Math.hypot(T.landX - pad.x, T.landZ - pad.z) <= pad.r + 1.2;
    m.completion = clamp((T.wpIndex + (onPad ? 1 : 0)) / (wps.length + 1) * 100, 0, 100);
    const offs = log.map(r => r.offRoute).filter(v => v !== null && v !== undefined);
    m.avgOffRoute = offs.length ? mean(offs) : 99;
    m.maxOffRoute = offs.length ? Math.max(...offs) : 99;
    const dA = cruiseLog.map(r => r.dAlt).filter(v => v !== null && v !== undefined);
    m.altErr = dA.length ? mean(dA.map(Math.abs)) : 99;
    m.landDist = landed ? Math.hypot(T.landX - pad.x, T.landZ - pad.z) : 99;
    m.landSpeed = landed ? (T.landVy || 0) : 99;
    const sp = log.map(r => Number(r.spd)).filter(v => v > 0.3);
    m.speedCV = sp.length && mean(sp) ? std(sp) / mean(sp) : 1;
  }

  const useHeading = $('chkHeading').checked;
  const items = [];
  let total = 0, maxTotal = 0;
  for (const it of SCORING[task.kind === 'route' ? 'route' : task.kind]) {
    if (it.optional === 'heading' && !useHeading) continue;
    const v = m[it.key];
    const s = lin(v, it.good, it.bad, it.pts, it.higherBetter);
    items.push({ name: it.name, value: v, unit: it.unit, score: s, pts: it.pts });
    total += s; maxTotal += it.pts;
  }
  let score = maxTotal ? total / maxTotal * 100 : 0;
  const badN = events.filter(e => e.level === 'bad').length;
  const midN = events.filter(e => e.level === 'mid').length;
  const evPenalty = Math.min(THRESH.eventPenaltyCap, badN * THRESH.eventPenaltyBad + midN * THRESH.eventPenaltyMid);
  score = Math.max(0, score - evPenalty);
  if (crashes > 0) score = Math.max(0, score - 10 * crashes);
  return {
    task: taskId, scene: curSceneId, drone: curDroneId, key: taskKey(),
    score: Math.round(score), items, metrics: m, events,
    eventPenalty: evPenalty,
    diagnostics: diagnose(task, m, useHeading, events),
  };
}

function diagnose(task, m, useHeading, events) {
  const d = [];
  const add = (level, text, tip) => d.push({ level, text, tip });
  if (m.crashes) add('bad', `碰撞 / 坠地 ${m.crashes} 次`, '看问题时间线里的位置，都是撞在哪个角上。下降和贴楼飞行前先减速。');
  const first = events.filter(e => e.level === 'bad')[0];
  if (first) add('bad', `${first.title}（${mmss(first.t)}）`, first.code === 'altdrop' ? '油门推得太快或收得太狠，高度变化要匀。' : first.code === 'hard' ? '离地 1 米内把下降速度压到 1.5 米/秒以内。' : '把这一条对应的位置单独再飞三次。');

  if (m.altStd > 0.4) add('bad', `高度波动大，标准差 ${fmt(m.altStd)} 米`, '找到悬停油门后只做小幅慢速修正，别猛推猛收。');
  else if (m.altStd > 0.2) add('mid', `高度有些起伏，标准差 ${fmt(m.altStd)} 米`, '注意保持油门稳定。');
  if (m.revThr > 8) add('mid', `油门来回修正 ${fmt(m.revThr, 1)} 次/10 秒`, '油门推一下、等一等，给飞机反应时间。');

  if (task.kind === 'hover') {
    if (m.reversals > 14) add('bad', `升降/副翼来回修正 ${fmt(m.reversals, 1)} 次/10 秒，修正过量`, '飞机开始漂移时轻推反向杆，停下来就回中，不要等偏大了再猛打。');
    else if (m.reversals > 8) add('mid', `修正偏频繁（${fmt(m.reversals, 1)} 次/10 秒）`, '修正动作再柔和一点。');
    if (m.avgHoriz > 0.6) {
      const dir = [];
      if (Math.abs(m.biasX) > 0.3) dir.push(m.biasX > 0 ? '偏右' : '偏左');
      if (Math.abs(m.biasZ) > 0.3) dir.push(m.biasZ > 0 ? '偏近（靠飞手）' : '偏远');
      add('bad', `位置保持不住，平均偏离 ${fmt(m.avgHoriz)} 米${dir.length ? '，整体' + dir.join('、') : ''}`, '盯住光圈和对面的参照物，一有移动趋势就修正。');
    }
    if (m.yawDrift > 20) add('mid', `机头偏转 ${fmt(m.yawDrift, 0)}°`, '悬停时方向杆保持中位，偏了用很小的修正回来。');
    if (Math.abs(m.altMean - 3) > 0.4) add('mid', `平均高度 ${fmt(m.altMean)} 米，${m.altMean < 3 ? '偏低' : '偏高'}（目标 3 米）`, '对照光圈和地面参照判断高度。');
  } else if (task.kind === 'eight') {
    if (m.completion < 100) add('bad', `只完成了 ${fmt(m.completion, 0)}% 的航点`, '先降速，保证整圈飞完，再提速度。');
    if (m.avgCross > 1) add('bad', `轨迹平均偏离 ${fmt(m.avgCross)} 米`, '转弯提前打舵，副翼和方向要配合，不要等过了航点再追。');
    if (m.crossLeft - m.crossRight > 0.4) add('mid', `左圈比右圈偏差大（${fmt(m.crossLeft)} vs ${fmt(m.crossRight)} 米）`, '左转是薄弱项，单独练左圈。');
    if (m.crossRight - m.crossLeft > 0.4) add('mid', `右圈比左圈偏差大（${fmt(m.crossRight)} vs ${fmt(m.crossLeft)} 米）`, '右转是薄弱项，单独练右圈。');
    if (m.speedCV > 0.35) add('mid', `速度忽快忽慢（不均匀度 ${fmt(m.speedCV)}）`, '升降杆保持固定推杆量，用方向和副翼控制转弯。');
    if (useHeading && m.headingErr > 30) add('mid', `机头和飞行方向平均差 ${fmt(m.headingErr, 0)}°`, '方向杆跟着转弯走，让机头始终朝前进方向。');
  } else {
    if (m.completion < 100) add('bad', `航线只完成 ${fmt(m.completion, 0)}%`, '先把航点一个个打准，再考虑速度。');
    if (m.avgOffRoute > 3) add('bad', `平均偏离航线 ${fmt(m.avgOffRoute)} 米`, '沿着黄色地面航线飞，不要抄近路。');
    else if (m.avgOffRoute > 1.5) add('mid', `航线偏差 ${fmt(m.avgOffRoute)} 米`, '转弯提前量再大一点。');
    if (m.landDist > 1.5 && m.landDist < 90) add('bad', `落点偏了 ${fmt(m.landDist)} 米`, '最后一个航点先对准投放点再下降，下降中少打副翼。');
    if (m.landSpeed > 1.5 && m.landSpeed < 90) add('bad', `接地垂直速度 ${fmt(m.landSpeed)} 米/秒`, '离地 1 米内收油门，慢慢贴地。');
    if (m.altErr > 2) add('mid', `高度偏差平均 ${fmt(m.altErr)} 米`, '对照航点高度飞，别忽高忽低。');
    if (DRONES[curDroneId].cargo && events.some(e => e.code === 'sharpturn')) add('mid', '物流机转弯过急', '物流机自重大，转弯前先把速度降到 3 米/秒以内。');
  }
  if (!d.length) add('good', '动作稳定，没有明显问题', '可以打开“加风扰”或换更重的机型提高难度。');
  return d;
}

function finishTask(reason) {
  if (T.phase === 'done') return;
  T.phase = 'done';
  const r = evaluate(T.task, T.log, T.crashes, EV.list.slice());
  r.log = T.log.slice();
  r.reason = reason || '完成';
  r.time = new Date().toLocaleTimeString();
  const key = r.key;
  const hist = attempts[key] || (attempts[key] = []);
  r.prevScore = hist.length ? hist[hist.length - 1].score : null;
  hist.push({ score: r.score, time: r.time });
  lastResult = r;
  selEvent = -1;
  setPrompt(`评估完成：${r.score} 分 · ${r.reason}`);
  showResult(r);
}

// ================= 12. 结果展示 =================
let selEvent = -1;
function showResult(r) {
  $('resultBox').style.display = '';
  const sc = $('resScore');
  sc.textContent = r.score;
  sc.className = 'score ' + (r.score >= 80 ? 'good' : r.score >= 60 ? 'mid' : 'badc');
  const task = TASKS[r.task];
  $('resTitle').textContent = `${task.name} · ${SCENES[r.scene].name} · ${DRONES[r.drone].name} · 用时 ${fmt(r.metrics.duration, 1)} 秒 · ${r.reason}`;
  $('resDelta').innerHTML = r.prevScore === null ? '本机第 1 次' :
    `上次 ${r.prevScore} 分<br><b class="${r.score >= r.prevScore ? 'good' : 'badc'}">${r.score >= r.prevScore ? '+' : ''}${r.score - r.prevScore}</b>`;
  $('resItems').innerHTML = '<tr><th>评分项</th><th>数值</th><th>得分</th></tr>' + r.items.map(it =>
    `<tr><td>${esc(it.name)}</td><td>${fmt(it.value, it.unit === '°' || it.unit === '%' ? 0 : 2)}${esc(it.unit)}</td><td>${fmt(it.score, 1)} / ${it.pts}</td></tr>`).join('') +
    (r.eventPenalty ? `<tr><td>问题事件扣分</td><td>${r.events.filter(e => e.level === 'bad').length} 严重 / ${r.events.filter(e => e.level === 'mid').length} 一般</td><td class="badc">-${r.eventPenalty}</td></tr>` : '') +
    (r.metrics.crashes ? `<tr><td>碰撞 / 坠地</td><td>${r.metrics.crashes} 次</td><td class="badc">-${10 * r.metrics.crashes}</td></tr>` : '');
  $('resDiag').innerHTML = r.diagnostics.map(x =>
    `<li><b class="${x.level === 'bad' ? 'badc' : x.level === 'mid' ? 'mid' : 'good'}">${esc(x.text)}</b><br><span class="muted small">建议：${esc(x.tip)}</span></li>`).join('');
  renderEvents();
  drawPlots(r);
  renderHistory();
  $('resultBox').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function renderEvents() {
  const r = lastResult;
  if (!r) return;
  if (!r.events.length) { $('resEvents').innerHTML = '<li style="cursor:default"><span class="t">--</span><span class="muted">这次没有检出问题事件</span></li>'; return; }
  $('resEvents').innerHTML = r.events.map((e, i) =>
    `<li data-ev="${i}" class="${i === selEvent ? 'on' : ''}"><span class="n ${e.level === 'mid' ? 'mid' : ''}">${i + 1}</span><span class="t">${mmss(e.t)}</span><span>${esc(e.title)}<br><span class="muted small">${esc(e.detail)}</span></span></li>`).join('');
  $('resEvents').querySelectorAll('li[data-ev]').forEach(li => {
    li.onclick = () => { selEvent = +li.dataset.ev; renderEvents(); drawPlots(lastResult); };
  });
}

function renderHistory() {
  const rows = [];
  for (const [k, arr] of Object.entries(attempts)) {
    if (!arr.length) continue;
    const [sc, tk, dr] = k.split('/');
    rows.push(`${SCENES[sc] ? SCENES[sc].name : sc}·${TASKS[tk] ? TASKS[tk].name : tk}·${DRONES[dr] ? DRONES[dr].name : dr}：` + arr.slice(-5).map(a => a.score).join(' → '));
  }
  $('history').innerHTML = rows.length ? rows.map(esc).join('<br>') : '还没有记录';
}

// ---------- 画图（平面图 / 回放共用） ----------
function fitMap(W, H, b, padding = 16) {
  const scale = Math.min((W - padding * 2) / (b.maxX - b.minX), (H - padding * 2) / (b.maxZ - b.minZ));
  const ox = (W - (b.maxX - b.minX) * scale) / 2 - b.minX * scale;
  const oz = (H - (b.maxZ - b.minZ) * scale) / 2 - b.minZ * scale;
  return { X: x => ox + x * scale, Z: z => oz + z * scale, scale };
}

function paintWorldBase(g, W, H, opts = {}) {
  const b = world.mapBounds;
  const { X, Z, scale } = fitMap(W, H, b);
  g.fillStyle = opts.bg || '#0b121a'; g.fillRect(0, 0, W, H);
  // 网格
  g.strokeStyle = '#182533'; g.lineWidth = 1;
  for (let v = Math.ceil(b.minX / 10) * 10; v <= b.maxX; v += 10) { g.beginPath(); g.moveTo(X(v), 0); g.lineTo(X(v), H); g.stroke(); }
  for (let v = Math.ceil(b.minZ / 10) * 10; v <= b.maxZ; v += 10) { g.beginPath(); g.moveTo(0, Z(v)); g.lineTo(W, Z(v)); g.stroke(); }
  // 障碍物
  for (const o of world.obstacles) {
    if (o.type === 'tree') {
      g.fillStyle = 'rgba(60,140,70,.75)';
      g.beginPath(); g.arc(X(o.x), Z(o.z), Math.max(1.5, o.r * scale), 0, Math.PI * 2); g.fill();
    } else {
      g.fillStyle = 'rgba(90,110,130,.85)';
      g.fillRect(X(o.x - o.w / 2), Z(o.z - o.d / 2), o.w * scale, o.d * scale);
      g.strokeStyle = 'rgba(150,175,200,.5)'; g.strokeRect(X(o.x - o.w / 2), Z(o.z - o.d / 2), o.w * scale, o.d * scale);
    }
  }
  // 起降点
  const home = world.pad;
  g.strokeStyle = '#e8a33c'; g.lineWidth = 2;
  g.beginPath(); g.arc(X(home.x), Z(home.z), Math.max(4, home.r * scale), 0, Math.PI * 2); g.stroke();
  // 航线
  const R = world.route;
  if (R) {
    g.strokeStyle = '#d4b106'; g.lineWidth = 2; g.setLineDash([7, 5]); g.beginPath();
    g.moveTo(X(0), Z(0));
    R.waypoints.forEach(w => g.lineTo(X(w.x), Z(w.z)));
    g.stroke(); g.setLineDash([]);
    R.waypoints.forEach((w, i) => {
      g.fillStyle = i < T.wpIndex ? '#3fb950' : '#ffe066';
      g.beginPath(); g.arc(X(w.x), Z(w.z), 4, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#0b121a'; g.font = 'bold 9px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(String(i + 1), X(w.x), Z(w.z) + 0.5);
    });
    g.strokeStyle = '#3fb950'; g.lineWidth = 2;
    g.beginPath(); g.arc(X(R.pad.x), Z(R.pad.z), Math.max(5, R.pad.r * scale), 0, Math.PI * 2); g.stroke();
  }
  const task = TASKS[T.task];
  if (task && task.kind === 'eight') {
    g.strokeStyle = 'rgba(212,177,6,.8)'; g.lineWidth = 2; g.setLineDash([6, 5]); g.beginPath();
    for (let i = 0; i <= 160; i++) { const q = eightPoint(i / 160); const x = X(q.x), y = Z(q.z); i ? g.lineTo(x, y) : g.moveTo(x, y); }
    g.stroke(); g.setLineDash([]);
  }
  if (task && task.kind === 'hover') {
    g.strokeStyle = '#ffdd33'; g.lineWidth = 2;
    g.beginPath(); g.arc(X(0), Z(0), Math.max(5, 0.8 * scale), 0, Math.PI * 2); g.stroke();
  }
  return { X, Z, scale, b };
}

function drawMinimap() {
  const c = $('minimap'), g = c.getContext('2d');
  const W = c.width, H = c.height;
  const { X, Z } = paintWorldBase(g, W, H);
  // 本次轨迹
  if (T.log.length > 1) {
    g.strokeStyle = '#4aa3ff'; g.lineWidth = 2.5; g.beginPath();
    T.log.forEach((r, i) => { i ? g.lineTo(X(r.x), Z(r.z)) : g.moveTo(X(r.x), Z(r.z)); });
    g.stroke();
  }
  // 无人机 + 机头方向
  const px = X(S.pos.x), pz = Z(S.pos.z);
  g.save(); g.translate(px, pz); g.rotate(-S.yaw);
  g.fillStyle = '#ff6b6b';
  g.beginPath(); g.moveTo(0, -9); g.lineTo(6, 7); g.lineTo(0, 4); g.lineTo(-6, 7); g.closePath(); g.fill();
  g.restore();
  // 比例尺
  g.fillStyle = '#8ca0b3'; g.font = '14px sans-serif'; g.textAlign = 'left'; g.textBaseline = 'alphabetic';
  g.fillText('20 米', 10, H - 10);
  g.strokeStyle = '#8ca0b3'; g.lineWidth = 2;
  const s20 = 20 * fitMap(W, H, world.mapBounds).scale;
  g.beginPath(); g.moveTo(60, H - 14); g.lineTo(60 + s20, H - 14); g.stroke();
}

function drawPlots(r) {
  // ---- 俯视回放 ----
  const c = $('plotTop'), g = c.getContext('2d');
  const W = c.width, H = c.height;
  const { X, Z, scale } = paintWorldBase(g, W, H);
  const ref = getRef(r.key);
  const line = (log, color, w) => {
    if (!log || log.length < 2) return;
    g.strokeStyle = color; g.lineWidth = w; g.beginPath();
    log.forEach((p, i) => { i ? g.lineTo(X(p.x), Z(p.z)) : g.moveTo(X(p.x), Z(p.z)); });
    g.stroke();
  };
  if (ref) line(ref.log, 'rgba(200,210,220,.5)', 4);
  line(r.log, '#4aa3ff', 2.5);
  // 问题点
  r.events.forEach((e, i) => {
    const x = X(e.x), y = Z(e.z);
    g.beginPath(); g.arc(x, y, i === selEvent ? 9 : 5, 0, Math.PI * 2);
    g.fillStyle = e.level === 'mid' ? '#d29922' : '#f85149'; g.fill();
    g.strokeStyle = '#0b121a'; g.lineWidth = 1.5; g.stroke();
    if (i === selEvent) {
      g.strokeStyle = '#ffffff'; g.lineWidth = 2;
      g.beginPath(); g.arc(x, y, 14, 0, Math.PI * 2); g.stroke();
      const label = `${mmss(e.t)} ${e.title}`;
      g.font = 'bold 15px sans-serif'; g.textAlign = 'left'; g.textBaseline = 'middle';
      const tw = g.measureText(label).width + 14;
      const lx = Math.min(W - tw - 6, x + 16), ly = Math.max(14, Math.min(H - 14, y - 18));
      g.fillStyle = 'rgba(10,18,26,.92)'; g.fillRect(lx, ly - 11, tw, 22);
      g.strokeStyle = '#4aa3ff'; g.strokeRect(lx, ly - 11, tw, 22);
      g.fillStyle = '#e6edf3'; g.fillText(label, lx + 7, ly + 1);
    }
  });
  g.fillStyle = '#8ca0b3'; g.font = '14px sans-serif'; g.textAlign = 'left'; g.textBaseline = 'alphabetic';
  g.fillText('↑ 远处　蓝：本次　灰：示范　红/黄点：问题', 10, 18);
  g.fillText('20 米', 10, H - 10);
  g.strokeStyle = '#8ca0b3'; g.lineWidth = 2;
  g.beginPath(); g.moveTo(58, H - 14); g.lineTo(58 + 20 * scale, H - 14); g.stroke();

  // ---- 高度曲线 ----
  const a = $('plotAlt'), h = a.getContext('2d');
  const AW = a.width, AH = a.height;
  h.clearRect(0, 0, AW, AH);
  h.fillStyle = '#0b121a'; h.fillRect(0, 0, AW, AH);
  const dur = Math.max(1, r.metrics.duration, ref ? ref.log[ref.log.length - 1].t : 0);
  const maxAlt = Math.max(8, ...r.log.map(p => p.y), ref ? Math.max(...ref.log.map(p => p.y)) : 0) * 1.15;
  const PX = t => 46 + t / dur * (AW - 60);
  const PY = y => AH - 22 - y / maxAlt * (AH - 40);
  h.strokeStyle = '#182533'; h.lineWidth = 1;
  for (let y = 0; y <= maxAlt; y += 2) { h.beginPath(); h.moveTo(40, PY(y)); h.lineTo(AW - 8, PY(y)); h.stroke(); h.fillStyle = '#8ca0b3'; h.font = '13px sans-serif'; h.fillText(y + 'm', 4, PY(y) + 4); }
  // 目标高度
  const tgt = TASKS[r.task].kind === 'route' ? routeAltTarget() : 3;
  h.strokeStyle = '#d4b106'; h.setLineDash([6, 5]); h.beginPath(); h.moveTo(40, PY(tgt)); h.lineTo(AW - 10, PY(tgt)); h.stroke(); h.setLineDash([]);
  h.fillStyle = '#8ca0b3'; h.font = '13px sans-serif';
  h.fillText(fmt(dur, 0) + 's', AW - 52, AH - 4);
  const aline = (log, color, w) => {
    if (!log || log.length < 2) return;
    h.strokeStyle = color; h.lineWidth = w; h.beginPath();
    log.forEach((p, i) => { i ? h.lineTo(PX(p.t), PY(p.y)) : h.moveTo(PX(p.t), PY(p.y)); });
    h.stroke();
  };
  if (ref) aline(ref.log, 'rgba(200,210,220,.5)', 3);
  aline(r.log, '#4aa3ff', 2);
  // 问题点
  r.events.forEach((e, i) => {
    h.beginPath(); h.arc(PX(e.t), PY(e.y), i === selEvent ? 7 : 4, 0, Math.PI * 2);
    h.fillStyle = e.level === 'mid' ? '#d29922' : '#f85149'; h.fill();
  });
}

const REF_KEY = 'droneSim.reference.';
function getRef(key) { try { return JSON.parse(localStorage.getItem(REF_KEY + key)); } catch (e) { return null; } }

// ================= 13. AI 点评 =================
function feedbackPayload(r) {
  const ref = getRef(r.key);
  return {
    scene: SCENES[r.scene].name,
    drone: DRONES[r.drone].name,
    task: TASKS[r.task].name,
    mode: '姿态模式（无 GPS 定点）',
    score: r.score,
    previousScore: r.prevScore,
    history: (attempts[r.key] || []).map(a => a.score),
    items: r.items.map(it => ({ name: it.name, value: +fmt(it.value), unit: it.unit, score: +fmt(it.score, 1), full: it.pts })),
    metrics: Object.fromEntries(Object.entries(r.metrics).map(([k, v]) => [k, typeof v === 'number' ? +v.toFixed(3) : v])),
    events: r.events.map(e => ({ time: e.t, level: e.level, title: e.title, detail: e.detail })),
    diagnostics: r.diagnostics.map(d => d.text),
    referenceScore: ref ? ref.score : null,
  };
}
function localFeedback(r) {
  const lines = [];
  const task = TASKS[r.task];
  lines.push(`${SCENES[r.scene].name}·${DRONES[r.drone].name}·${task.name}，本次 ${r.score} 分${r.prevScore !== null ? `，比上次${r.score >= r.prevScore ? '提高' : '下降'}了 ${Math.abs(r.score - r.prevScore)} 分` : ''}。`);
  const bad = r.events.filter(e => e.level === 'bad');
  const mid = r.events.filter(e => e.level === 'mid');
  if (bad.length) lines.push(`最需要改的是 ${mmss(bad[0].t)} 的“${bad[0].title}”：${bad[0].detail}。`);
  else if (mid.length) lines.push(`最需要改的是 ${mmss(mid[0].t)} 的“${mid[0].title}”：${mid[0].detail}。`);
  const second = r.diagnostics.find(d => d.level !== 'good' && !(bad[0] && d.text.startsWith(bad[0].title)));
  if (second) lines.push(`其次：${second.text}。${second.tip}`);
  const goal = task.kind === 'hover' ? '高度标准差压到 0.2 米以内，平均偏差 0.5 米以内'
    : task.kind === 'eight' ? '轨迹平均偏差压到 0.8 米以内，整圈飞完'
      : '航线零碰撞、投放点偏差 1 米以内，接地速度 1 米/秒以内';
  lines.push(`下次练习目标：${goal}。`);
  return lines.join('\n');
}
async function requestAI() {
  if (!lastResult) return;
  const box = $('aiBox'); box.style.display = ''; box.textContent = '正在生成点评…';
  try {
    if (location.protocol === 'file:') throw new Error('no-server');
    const res = await fetch('api/feedback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(feedbackPayload(lastResult)) });
    const j = await res.json();
    if (!res.ok || !j.text) throw new Error(j.error || 'AI 服务不可用');
    box.innerHTML = `<b>教员点评</b><span class="muted small">（${esc(j.model || '')}）</span>\n${esc(j.text)}`;
  } catch (e) {
    const why = e.message === 'no-server' ? '直接打开了网页文件，需要 node server.js' : e.message;
    box.innerHTML = `<b>教员点评</b><span class="muted small">（本地规则生成，未接入大模型：${esc(why)}）</span>\n${esc(localFeedback(lastResult))}`;
  }
}

function exportCSV() {
  if (!lastResult || !lastResult.log.length) return;
  const cols = Object.keys(lastResult.log[0]);
  const csv = [cols.join(',')].concat(lastResult.log.map(r => cols.map(c => r[c] === null || r[c] === undefined ? '' : (typeof r[c] === 'number' ? r[c].toFixed(4) : r[c])).join(','))).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv' }));
  a.download = `flight_${lastResult.scene}_${lastResult.task}_${Date.now()}.csv`; a.click();
}

// ================= 14. 手柄面板与校准 =================
let cal = null;
const CAL_STEPS = [
  { text: '① 油门拉到最低，方向、升降、副翼都回中，然后点“下一步”。', kind: 'rest' },
  { text: '② 把<b>油门</b>杆上下推到底几次，然后点“下一步”。', fn: 'throttle' },
  { text: '③ 把<b>方向</b>杆（偏航）左右打到底几次，然后点“下一步”。', fn: 'yaw' },
  { text: '④ 把<b>升降</b>杆（俯仰）前后推到底几次，然后点“下一步”。', fn: 'pitch' },
  { text: '⑤ 把<b>副翼</b>杆（横滚）左右打到底几次，然后点“下一步”。', fn: 'roll' },
  { text: '⑥ 同时保持：油门最高、方向打到最右、升降推到最前、副翼打到最右，然后点“完成”。', kind: 'pose' },
];
function startCal() {
  if (!getPad()) { toast('没检测到手柄。请插上 USB，拨动一下摇杆后再试。'); return; }
  cal = { step: 0, rest: null, ranges: null, assigned: {} };
  renderCal();
}
function renderCal() {
  const box = $('calBox');
  if (!cal) { box.style.display = 'none'; return; }
  box.style.display = '';
  const st = CAL_STEPS[cal.step];
  box.innerHTML = `<div class="card">${st.text}<div class="row"><button id="calNext" class="primary">${cal.step === CAL_STEPS.length - 1 ? '完成' : '下一步'}</button><button id="calCancel">取消</button></div></div>`;
  $('calNext').onclick = calNext;
  $('calCancel').onclick = () => { cal = null; renderCal(); };
  const pad = getPad();
  cal.ranges = pad ? pad.axes.map(v => ({ min: v, max: v })) : null;
}
function calTrack(pad) {
  if (!cal || !cal.ranges) return;
  pad.axes.forEach((v, i) => { const r = cal.ranges[i]; if (!r) return; r.min = Math.min(r.min, v); r.max = Math.max(r.max, v); });
}
function calNext() {
  const pad = getPad(); if (!pad || !cal) return;
  const st = CAL_STEPS[cal.step];
  if (st.kind === 'rest') cal.rest = [...pad.axes];
  else if (st.fn) {
    let best = -1, bestRange = 0;
    cal.ranges.forEach((r, i) => {
      if (Object.values(cal.assigned).some(a => a.axis === i)) return;
      const range = r.max - r.min; if (range > bestRange) { bestRange = range; best = i; }
    });
    if (best < 0 || bestRange < 0.5) { toast('没识别到明显的摇杆动作，请把摇杆推到底再试一次。'); renderCal(); return; }
    cal.assigned[st.fn] = { axis: best, min: cal.ranges[best].min, max: cal.ranges[best].max };
  } else if (st.kind === 'pose') {
    const a = cal.assigned, n = {};
    if (!a.throttle || !a.yaw || !a.pitch || !a.roll) { toast('还有通道没识别到，请重新校准。'); cal = null; renderCal(); return; }
    const thrRest = cal.rest[a.throttle.axis], thrHigh = pad.axes[a.throttle.axis];
    n.throttle = { axis: a.throttle.axis, kind: 'throttle', inv: false, lo: thrRest, hi: thrHigh };
    for (const fn of ['yaw', 'pitch', 'roll']) {
      const c = cal.rest[a[fn].axis];
      n[fn] = { axis: a[fn].axis, kind: 'center', c, min: a[fn].min, max: a[fn].max, inv: pad.axes[a[fn].axis] < c };
    }
    padMap = n; saveMap(); cal = null; renderCal(); renderMap();
    toast('校准完成，已保存在本机浏览器。');
    return;
  }
  cal.step++; renderCal();
}
const FN_NAMES = { throttle: '油门', yaw: '方向', pitch: '升降', roll: '副翼' };
function renderMap() {
  const pad = getPad(); const n = pad ? pad.axes.length : 8;
  $('mapTable').innerHTML = '<tr><th>功能</th><th>轴</th><th>反向</th></tr>' + Object.keys(FN_NAMES).map(fn =>
    `<tr><td>${FN_NAMES[fn]}</td><td><select data-fn="${fn}">${Array.from({ length: n }, (_, i) => `<option value="${i}" ${padMap[fn].axis === i ? 'selected' : ''}>轴 ${i}</option>`).join('')}</select></td>
     <td><input type="checkbox" data-inv="${fn}" ${padMap[fn].inv ? 'checked' : ''}></td></tr>`).join('');
  $('mapTable').querySelectorAll('select').forEach(s => s.onchange = () => { padMap[s.dataset.fn].axis = +s.value; saveMap(); });
  $('mapTable').querySelectorAll('input').forEach(s => s.onchange = () => { padMap[s.dataset.inv].inv = s.checked; saveMap(); });
}
let lastPadId = null;
function updatePadPanel(inp) {
  const pad = inp.pad || getPad();
  if (!pad) { if (lastPadId !== null) { $('padName').textContent = '手柄已断开。没有手柄也可以用键盘起飞。'; $('rawAxes').innerHTML = ''; lastPadId = null; } return; }
  if (pad.id !== lastPadId) { lastPadId = pad.id; $('padName').textContent = '已连接：' + pad.id; renderMap(); }
  calTrack(pad);
  $('rawAxes').innerHTML = pad.axes.map((v, i) => {
    const l = v < 0 ? 50 + v * 50 : 50, w = Math.abs(v) * 50;
    return `<div class="axisbar"><span style="width:38px">轴 ${i}</span><div class="bar"><i style="left:${l}%;width:${w}%"></i></div><span style="width:44px;text-align:right">${v.toFixed(2)}</span></div>`;
  }).join('');
}

// ================= 15. 界面：场景 / 机型 / 科目 =================
function renderScenes() {
  $('sceneList').innerHTML = Object.values(SCENES).map(s =>
    `<button class="pick ${s.id === curSceneId ? 'on' : ''}" data-scene="${s.id}"><b>${esc(s.name)}</b><span>${esc(s.desc)}</span></button>`).join('');
  $('sceneList').querySelectorAll('[data-scene]').forEach(b => b.onclick = () => switchScene(b.dataset.scene));
}
function renderDrones() {
  $('droneList').innerHTML = Object.values(DRONES).map(d =>
    `<button class="pick ${d.id === curDroneId ? 'on' : ''}" data-drone="${d.id}"><b>${esc(d.name)}</b><span>${esc(d.desc)}</span></button>`).join('');
  $('droneList').querySelectorAll('[data-drone]').forEach(b => b.onclick = () => switchDrone(b.dataset.drone));
  $('droneDesc').textContent = `${droneDef().name}：最大倾角 ${Math.round(droneDef().maxTilt / D2R)}° · 自重 ${droneDef().mass} 公斤${droneDef().cargo ? ' · 带货' : ''}`;
}
function renderTasks() {
  const ids = sceneDef().tasks;
  $('taskList').innerHTML = ids.map(id => {
    const t = TASKS[id];
    return `<button data-task="${id}"><span>${esc(t.name)}<br><span class="muted small">${esc(t.desc)}</span></span><span class="small muted">${t.limit} 秒</span></button>`;
  }).join('');
  $('taskList').querySelectorAll('[data-task]').forEach(b => b.onclick = () => openBrief(b.dataset.task));
}

let pendingTask = null;
function openBrief(taskId) {
  const t = TASKS[taskId];
  if (!t) return;
  pendingTask = taskId;
  $('briefTitle').textContent = `${SCENES[t.scene].name} · ${t.name}`;
  $('briefTags').innerHTML = `<span class="tag">${esc(droneDef().name)}</span><span class="tag">时限 ${t.limit} 秒</span><span class="tag">姿态模式</span>`;
  $('briefBody').innerHTML =
    `<h4>目标</h4><div>${esc(t.brief.goal)}</div>` +
    `<h4>操作要点</h4><ol>${t.brief.ops.map(o => `<li>${esc(o)}</li>`).join('')}</ol>` +
    `<h4>评分标准</h4><div class="small">${esc(t.brief.score)}</div>`;
  $('brief').hidden = false;
}
function closeBrief() { $('brief').hidden = true; pendingTask = null; }

function switchScene(id, silent) {
  if (!SCENES[id]) return;
  if (id === curSceneId && !silent) { toast('已经是这个场景'); return; }
  curSceneId = id;
  applyScene(id);
  // 训练场默认飞手视角（考试站位）；航线场景距离远，默认跟随视角
  camMode = id === 'training' ? 0 : 1; $('camName').textContent = CAM_NAMES[camMode];
  renderScenes(); renderTasks();
  $('resultBox').style.display = 'none';
  $('aiBox').style.display = 'none';
  stopFlight();
  $('hudTitle').textContent = `${SCENES[id].name} · ${droneDef().name}`;
  drawMinimap();
  if (!silent) setPrompt('场景已切换：' + SCENES[id].name + ' · 选一个科目开始');
}
function switchDrone(id) {
  if (!DRONES[id]) return;
  curDroneId = id;
  applyDrone(id);
  renderDrones();
  $('resultBox').style.display = 'none';
  stopFlight();
  $('hudTitle').textContent = `${SCENES[curSceneId].name} · ${DRONES[id].name}`;
  setPrompt('机型已切换：' + DRONES[id].name + ' · 起飞试试手感');
}
function stopFlight() {
  T.task = null; T.phase = 'prep'; T.log = []; T.t = 0; T.cpIndex = 0; T.wpIndex = 0;
  $('hudTask').textContent = '自由练习';
  $('lblHeading').style.display = 'none';
  resetDrone();
}

function updateHUD(inp) {
  $('hudAlt').textContent = fmt(S.pos.y, 1) + ' m';
  $('hudSpd').textContent = fmt(Math.hypot(S.vel.x, S.vel.z), 1) + ' m/s';
  $('hudThr').textContent = Math.round(inp.throttle * 100) + '%';
  $('hudYaw').textContent = Math.round(deg(-S.yaw)) + '°';
  $('hudInput').textContent = inp.source;
  $('hudWind').textContent = $('chkWind').checked ? '有风扰' : '无';
  const L = $('stickL').firstElementChild, R = $('stickR').firstElementChild;
  L.style.left = (50 + inp.yaw * 42) + '%'; L.style.top = (50 - (inp.throttle * 2 - 1) * 42) + '%';
  R.style.left = (50 + inp.roll * 42) + '%'; R.style.top = (50 - inp.pitch * 42) + '%';
}

// ================= 16. 引导 =================
const GUIDE_KEY = 'droneSim.guideSeen.v1';
function initGuide() {
  let seen = false;
  try { seen = localStorage.getItem(GUIDE_KEY) === '1'; } catch (e) {}
  $('guide').hidden = seen;
  $('guideOk').onclick = () => { $('guide').hidden = true; try { localStorage.setItem(GUIDE_KEY, '1'); } catch (e) {} };
  $('btnGuide').onclick = () => { $('guide').hidden = false; };
  $('briefCancel').onclick = closeBrief;
  $('briefGo').onclick = () => { const t = pendingTask; closeBrief(); if (t) startTask(t); };
}

// ================= 17. 主循环 =================
let lastT = performance.now(), uiAcc = 0, mapAcc = 0;
function frame(now) {
  const dt = Math.min(0.05, (now - lastT) / 1000); lastT = now;
  const inp = readInput(dt);
  const steps = Math.max(1, Math.ceil(dt / CFG.substep));
  for (let i = 0; i < steps; i++) {
    physics(inp, dt / steps);
    taskStep(inp, dt / steps);
    if (T.phase === 'done') break;
  }
  droneModel.position.copy(S.pos); droneModel.position.y += 0.06;
  droneModel.rotation.set(0, 0, 0);
  droneModel.rotateY(S.yaw); droneModel.rotateX(-S.pitch); droneModel.rotateZ(-S.roll);
  rotors.forEach(r => { r.rotation.y += dt * (6 + inp.throttle * 40); });
  shadow.position.set(S.pos.x, surfaceAt(S.pos.x, S.pos.z) + 0.04, S.pos.z);
  shadow.scale.setScalar(1 + Math.max(0, S.pos.y - surfaceAt(S.pos.x, S.pos.z)) * 0.08);
  updateCamera();
  renderer.render(scene, camera);

  uiAcc += dt;
  if (uiAcc > 0.06) { uiAcc = 0; updateHUD(inp); updatePadPanel(inp); }
  mapAcc += dt;
  if (mapAcc > 0.1) { mapAcc = 0; drawMinimap(); }
  requestAnimationFrame(frame);
}

// ================= 18. 绑定与启动 =================
$('btnCam').onclick = cycleCamera;
$('btnRetry').onclick = () => { if (lastResult) startTask(lastResult.task); };
$('btnAI').onclick = requestAI;
$('btnCSV').onclick = exportCSV;
$('btnRef').onclick = () => {
  if (!lastResult) return;
  try { localStorage.setItem(REF_KEY + lastResult.key, JSON.stringify({ score: lastResult.score, log: lastResult.log })); } catch (e) {}
  drawPlots(lastResult);
  toast('已把这次飞行设为示范，之后的回放会叠加显示。');
};
$('btnCal').onclick = startCal;
$('btnCalReset').onclick = () => { padMap = JSON.parse(JSON.stringify(DEFAULT_MAP)); saveMap(); renderMap(); toast('已恢复默认轴映射。'); };
addEventListener('gamepadconnected', () => { lastPadId = null; toast('检测到手柄：' + (getPad() ? getPad().id : '')); });

applyScene(curSceneId);
applyDrone(curDroneId);
initGuide();
renderScenes();
renderDrones();
renderTasks();
renderMap();
resize();
resetDrone();
$('lblHeading').style.display = 'none';
setPrompt('按右侧 ①②③ 依次选场景、机型、科目');
$('hudTitle').textContent = `${SCENES[curSceneId].name} · ${DRONES[curDroneId].name}`;
drawMinimap();
requestAnimationFrame(frame);

// ================= 19. 自动化测试钩子 =================
window.__droneSim = {
  setInput: v => { debugInput = v; },
  clearInput: () => { debugInput = null; },
  state: () => ({
    scene: curSceneId, drone: curDroneId, task: T.task, phase: T.phase,
    pos: S.pos.toArray(), vel: S.vel.toArray(), yaw: S.yaw,
    cp: T.cpIndex, wp: T.wpIndex, landed: S.landed, crashes: T.crashes,
    events: EV.list.length, t: +T.t.toFixed(2),
  }),
  teleport: (x, y, z, vx = 0, vy = 0, vz = 0, yaw = 0) => {
    S.pos.set(x, y, z); S.prev.copy(S.pos); S.vel.set(vx, vy, vz); S.yaw = yaw; S.landed = false;
  },
  lastResult: () => lastResult,
  setScene: id => switchScene(id),
  setDrone: id => switchDrone(id),
  startTask: id => startTask(id),
  finish: () => { if (T.task && T.phase !== 'done') finishTask('手动结束'); },
  scenes: () => Object.keys(SCENES),
  drones: () => Object.keys(DRONES),
  tasks: () => sceneDef().tasks.slice(),
  route: () => world && world.route ? JSON.parse(JSON.stringify(world.route)) : null,
  obstacles: () => (world ? world.obstacles : []),
  briefOpen: () => !$('brief').hidden,
  selectEvent: i => { selEvent = i; renderEvents(); if (lastResult) drawPlots(lastResult); },
  // 手动按固定步长推进仿真（验收用；不启动后台自动飞行）
  step: (sec = 0.1) => {
    const n = Math.max(1, Math.round(sec / CFG.substep));
    for (let i = 0; i < n; i++) {
      const inp = readInput(CFG.substep);
      physics(inp, CFG.substep);
      taskStep(inp, CFG.substep);
      if (T.phase === 'done') break;
    }
    return window.__droneSim.state();
  },
};
})();
