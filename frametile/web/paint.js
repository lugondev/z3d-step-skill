/* FrameTile Studio — paint tool: colour the print meshes per triangle, export a multi-colour 3MF.
 *
 * Colour slot k (0-based) = filament / extruder k+1 in the slicer.
 * 3MF carries the colours three ways so every common slicer picks them up:
 *   paint_color="…"               Bambu Studio / OrcaSlicer (MMU painting)
 *   slic3rpe:mmu_segmentation="…" PrusaSlicer / SuperSlicer
 *   pid/p1 → <basematerials>      core 3MF spec (Windows 3D Viewer, lib3mf, Cura, …)
 * The paint string is TriangleSelector's bitstream for an unsplit triangle in state k+1:
 *   state 1 → "4", 2 → "8", 3 → "0C", 4 → "1C", … 16 → "DC".
 */
import * as THREE from "three";

export const MAX_SLOTS = 8;
const DEFAULT_SLOTS = ["#d9d9d6", "#f07c1e", "#2b2b2b", "#2f6fd6"];   // = engine part colours: tile grey, connector orange, TPU black

export function paintCode(slot) {
  const n = slot + 1;                       // extruder state, 1-based
  if (n < 3) return n === 1 ? "4" : "8";
  return ((n - 3) & 15).toString(16).toUpperCase() + "C";
}

/* ---------- per-mesh paint data, kept across rebuilds of the same STL url ---------- */
const store = new Map();   // url -> {slots: Uint8Array(triCount)}

export function createPainter({ camera, renderer, controls, getMeshes, onChange }) {
  const P = {
    on: false, tool: "face", angle: 10, radius: 3, slot: 0,
    palette: loadPalette(), undo: [],
  };
  const ray = new THREE.Raycaster();
  const v2 = new THREE.Vector2();

  function loadPalette() {
    try { const p = JSON.parse(localStorage.getItem("ft_palette") || "null"); if (Array.isArray(p) && p.length) return p.slice(0, MAX_SLOTS); } catch (e) {}
    return [...DEFAULT_SLOTS];
  }
  function savePalette() { try { localStorage.setItem("ft_palette", JSON.stringify(P.palette)); } catch (e) {} }

  function slotOfColor(hex) {
    hex = hex.toLowerCase();
    let i = P.palette.findIndex(c => c.toLowerCase() === hex);
    if (i < 0 && P.palette.length < MAX_SLOTS) { P.palette.push(hex); savePalette(); i = P.palette.length - 1; }
    return Math.max(i, 0);
  }

  /* attach paint data to a freshly loaded mesh (call for every part mesh after show()) */
  function attach(mesh, url, baseColor) {
    const tri = mesh.geometry.attributes.position.count / 3;
    let d = store.get(url);
    if (!d || d.slots.length !== tri) {
      d = { slots: new Uint8Array(tri).fill(slotOfColor(baseColor)) };
      store.set(url, d);
    }
    mesh.userData.paint = d; mesh.userData.url = url; mesh.userData.baseColor = baseColor;
    refresh(mesh);
  }

  function refresh(mesh) {
    const d = mesh.userData.paint; if (!d) return;
    const g = mesh.geometry, n = g.attributes.position.count;
    let col = g.attributes.color;
    if (!col || col.count !== n) { col = new THREE.BufferAttribute(new Float32Array(n * 3), 3); g.setAttribute("color", col); }
    const cs = P.palette.map(h => new THREE.Color(h));
    for (let t = 0; t < d.slots.length; t++) {
      const c = cs[d.slots[t]] || cs[0];
      for (let k = 0; k < 3; k++) col.setXYZ(t * 3 + k, c.r, c.g, c.b);
    }
    col.needsUpdate = true;
    mesh.material.vertexColors = true; mesh.material.color.set(0xffffff); mesh.material.needsUpdate = true;
  }
  const refreshAll = () => getMeshes().forEach(refresh);

  /* ---------- topology helpers (lazy, cached on the geometry) ---------- */
  function topo(mesh) {
    const g = mesh.geometry;
    if (g.userData.topo) return g.userData.topo;
    const pos = g.attributes.position.array, nT = pos.length / 9;
    const vid = new Uint32Array(nT * 3), map = new Map(); let nv = 0;
    for (let i = 0; i < nT * 3; i++) {
      const k = `${Math.round(pos[i * 3] * 1e4)},${Math.round(pos[i * 3 + 1] * 1e4)},${Math.round(pos[i * 3 + 2] * 1e4)}`;
      let id = map.get(k); if (id === undefined) { id = nv++; map.set(k, id); } vid[i] = id;
    }
    const edges = new Map();   // "a_b" -> [tri…]
    for (let t = 0; t < nT; t++) for (let e = 0; e < 3; e++) {
      const a = vid[t * 3 + e], b = vid[t * 3 + (e + 1) % 3], k = a < b ? a + "_" + b : b + "_" + a;
      (edges.get(k) || edges.set(k, []).get(k)).push(t);
    }
    const adj = Array.from({ length: nT }, () => []);
    for (const ts of edges.values()) for (const a of ts) for (const b of ts) if (a !== b) adj[a].push(b);
    const nrm = new Float32Array(nT * 3), cen = new Float32Array(nT * 3);
    const A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3();
    for (let t = 0; t < nT; t++) {
      A.fromArray(pos, t * 9); B.fromArray(pos, t * 9 + 3); C.fromArray(pos, t * 9 + 6);
      cen.set([(A.x + B.x + C.x) / 3, (A.y + B.y + C.y) / 3, (A.z + B.z + C.z) / 3], t * 3);
      B.sub(A); C.sub(A); B.cross(C).normalize(); nrm.set([B.x, B.y, B.z], t * 3);
    }
    return (g.userData.topo = { nT, vid, nv, adj, nrm, cen });
  }

  /* ---------- picking ---------- */
  function pick(ev) {
    const r = renderer.domElement.getBoundingClientRect();
    v2.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(v2, camera);
    const hit = ray.intersectObjects(getMeshes(), false)[0];
    return hit && hit.object.userData.paint ? hit : null;
  }

  /* ---------- tools ---------- */
  function pushUndo(mesh) {
    P.undo.push({ d: mesh.userData.paint, url: mesh.userData.url, prev: mesh.userData.paint.slots.slice() });
    if (P.undo.length > 40) P.undo.shift();
  }
  function fillFace(mesh, t0, global) {
    const T = topo(mesh), s = mesh.userData.paint.slots, cos = Math.cos(THREE.MathUtils.degToRad(P.angle));
    const nx = T.nrm[t0 * 3], ny = T.nrm[t0 * 3 + 1], nz = T.nrm[t0 * 3 + 2];
    const ok = t => T.nrm[t * 3] * nx + T.nrm[t * 3 + 1] * ny + T.nrm[t * 3 + 2] * nz >= cos;
    if (global) { for (let t = 0; t < T.nT; t++) if (ok(t)) s[t] = P.slot; return; }
    const seen = new Uint8Array(T.nT), st = [t0]; seen[t0] = 1;
    while (st.length) { const t = st.pop(); s[t] = P.slot; for (const u of T.adj[t]) if (!seen[u] && ok(u)) { seen[u] = 1; st.push(u); } }
  }
  function brush(mesh, point) {
    const T = topo(mesh), s = mesh.userData.paint.slots, pos = mesh.geometry.attributes.position.array;
    const p = mesh.worldToLocal(point.clone()), r2 = P.radius * P.radius;
    for (let t = 0; t < T.nT; t++) {
      let near = (T.cen[t * 3] - p.x) ** 2 + (T.cen[t * 3 + 1] - p.y) ** 2 + (T.cen[t * 3 + 2] - p.z) ** 2 <= r2;
      for (let k = 0; k < 3 && !near; k++) { const o = t * 9 + k * 3; near = (pos[o] - p.x) ** 2 + (pos[o + 1] - p.y) ** 2 + (pos[o + 2] - p.z) ** 2 <= r2; }
      if (near) s[t] = P.slot;
    }
  }
  function apply(hit, ev) {
    const m = hit.object;
    if (ev.altKey) { P.slot = m.userData.paint.slots[hit.faceIndex]; onChange?.(); return; }   // eyedropper
    if (P.tool === "face") fillFace(m, hit.faceIndex, ev.shiftKey);
    else if (P.tool === "brush") brush(m, hit.point);
    else m.userData.paint.slots.fill(P.slot);
    // same STL shown twice (kit view) shares data → refresh every mesh using it
    getMeshes().filter(o => o.userData.paint === m.userData.paint).forEach(refresh);
    onChange?.();
  }

  /* ---------- pointer handling (capture phase on the host so we run before OrbitControls) ---------- */
  let down = null, stroke = null;
  const host = renderer.domElement.parentElement;
  host.addEventListener("pointerdown", ev => {
    if (!P.on || ev.button !== 0 || ev.target !== renderer.domElement) return;
    down = { x: ev.clientX, y: ev.clientY };
    if (P.tool === "brush" && !ev.altKey) {
      const hit = pick(ev);
      if (hit) { controls.enabled = false; stroke = hit.object; pushUndo(hit.object); apply(hit, ev); }
    }
  }, true);
  host.addEventListener("pointermove", ev => {
    if (!stroke) return;
    const hit = pick(ev); if (hit && hit.object.userData.paint === stroke.userData.paint) apply(hit, ev);
  });
  window.addEventListener("pointerup", ev => {
    if (stroke) { stroke = null; controls.enabled = true; down = null; return; }
    if (!P.on || !down || ev.button !== 0) { down = null; return; }
    const moved = Math.hypot(ev.clientX - down.x, ev.clientY - down.y) > 4; down = null;
    if (moved) return;                                   // it was an orbit drag
    const hit = pick(ev); if (!hit) return;
    if (!ev.altKey) pushUndo(hit.object);
    apply(hit, ev);
  });
  window.addEventListener("keydown", ev => {
    if (!P.on || ev.target.closest?.("input,select,textarea")) return;
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "z") { ev.preventDefault(); undo(); }
    else if (/^[1-8]$/.test(ev.key) && +ev.key <= P.palette.length) { P.slot = +ev.key - 1; onChange?.(); }
    else if (ev.key === "f") { P.tool = "face"; onChange?.(); }
    else if (ev.key === "b") { P.tool = "brush"; onChange?.(); }
    else if (ev.key === "p") { P.tool = "part"; onChange?.(); }
  });

  function undo() {
    const u = P.undo.pop(); if (!u) return;
    u.d.slots.set(u.prev); refreshAll(); onChange?.();
  }
  function clearAll() {
    for (const m of getMeshes()) { pushUndo(m); m.userData.paint.slots.fill(slotOfColor(m.userData.baseColor || P.palette[0])); }
    refreshAll(); onChange?.();
  }
  function setColor(i, hex) { P.palette[i] = hex; savePalette(); refreshAll(); onChange?.(); }
  const EXTRA = ["#f2f2ee", "#3aa655", "#d0342c", "#f2c230", "#8e44ad", "#8a9099", "#e86fa6", "#00a3a3", "#7a4a2a"];
  function addSlot() {
    if (P.palette.length >= MAX_SLOTS) return;
    P.palette.push([...DEFAULT_SLOTS, ...EXTRA].find(c => !P.palette.includes(c)) || "#888888");
    P.slot = P.palette.length - 1; savePalette(); onChange?.();
  }
  function removeSlot(i) {
    if (P.palette.length <= 1) return;
    P.palette.splice(i, 1);
    for (const d of store.values()) for (let t = 0; t < d.slots.length; t++) { const v = d.slots[t]; d.slots[t] = v === i ? 0 : v > i ? v - 1 : v; }
    P.undo = []; P.slot = Math.min(P.slot, P.palette.length - 1); savePalette(); refreshAll(); onChange?.();
  }
  /* slots actually used by the meshes on screen, with triangle counts */
  function usage() {
    const u = new Map();
    for (const m of getMeshes()) for (const v of m.userData.paint.slots) u.set(v, (u.get(v) || 0) + 1);
    return u;
  }

  const has = url => store.has(url);
  return { P, has, attach, refresh, refreshAll, undo, clearAll, setColor, addSlot, removeSlot, usage,
           export3mf: (name) => export3mf(getMeshes(), P.palette, name) };
}

/* ---------------- 3MF writer ---------------- */
const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function meshXML(mesh, id) {
  const pos = mesh.geometry.attributes.position.array, slots = mesh.userData.paint.slots;
  const map = new Map(), verts = [], tris = [];
  const vtx = i => {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    const k = `${Math.round(x * 1e4)},${Math.round(y * 1e4)},${Math.round(z * 1e4)}`;
    let id = map.get(k);
    if (id === undefined) { id = verts.length; map.set(k, id); verts.push(`<vertex x="${+x.toFixed(5)}" y="${+y.toFixed(5)}" z="${+z.toFixed(5)}"/>`); }
    return id;
  };
  for (let t = 0; t < slots.length; t++) {
    const a = vtx(t * 3), b = vtx(t * 3 + 1), c = vtx(t * 3 + 2);
    if (a === b || b === c || a === c) continue;     // degenerate after welding
    const code = paintCode(slots[t]);
    tris.push(`<triangle v1="${a}" v2="${b}" v3="${c}" pid="1" p1="${slots[t]}" paint_color="${code}" slic3rpe:mmu_segmentation="${code}"/>`);
  }
  return `<object id="${id}" type="model" name="${esc(mesh.userData.name || "part")}" pid="1" pindex="${slots[0] ?? 0}"><mesh><vertices>${verts.join("")}</vertices><triangles>${tris.join("")}</triangles></mesh></object>`;
}

export async function export3mf(meshes, palette, name = "frametile") {
  const objs = [], items = [];
  meshes.forEach((m, i) => {
    const id = i + 2;
    objs.push(meshXML(m, id));
    const p = m.position;
    items.push(`<item objectid="${id}" transform="1 0 0 0 1 0 0 0 1 ${+p.x.toFixed(4)} ${+p.y.toFixed(4)} ${+p.z.toFixed(4)}" printable="1"/>`);
  });
  const mats = palette.map((c, i) => `<base name="Filament ${i + 1}" displaycolor="${c.toUpperCase()}FF"/>`).join("");
  const model = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:slic3rpe="http://schemas.slic3r.org/3mf/2017/06">
<metadata name="Title">${esc(name)}</metadata>
<metadata name="Application">FrameTile Studio</metadata>
<metadata name="slic3rpe:Version3mf">1</metadata>
<metadata name="slic3rpe:MmPaintingVersion">1</metadata>
<resources><basematerials id="1">${mats}</basematerials>${objs.join("")}</resources>
<build>${items.join("")}</build>
</model>`;
  const files = [
    ["[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/><Default Extension="txt" ContentType="text/plain"/></Types>`],
    ["_rels/.rels", `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>`],
    ["3D/3dmodel.model", model],
    ["Metadata/filaments.txt", "FrameTile Studio - filament slots\r\n" + palette.map((c, i) => `Filament ${i + 1}: ${c}`).join("\r\n") + "\r\n"],
  ];
  return zip(files);
}

/* ---------------- minimal ZIP (deflate via CompressionStream when available) ---------------- */
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(b) { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
async function deflate(b) {
  if (typeof CompressionStream === "undefined") return null;
  try { return new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer()); }
  catch (e) { return null; }
}
async function zip(files) {
  const enc = new TextEncoder(), parts = [], central = []; let off = 0;
  for (const [name, text] of files) {
    const raw = enc.encode(text), nm = enc.encode(name), crc = crc32(raw);
    const def = await deflate(raw), method = def && def.length < raw.length ? 8 : 0, data = method ? def : raw;
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, method, true);
    h.setUint32(14, crc, true); h.setUint32(18, data.length, true); h.setUint32(22, raw.length, true); h.setUint16(26, nm.length, true);
    parts.push(new Uint8Array(h.buffer), nm, data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, method, true);
    c.setUint32(16, crc, true); c.setUint32(20, data.length, true); c.setUint32(24, raw.length, true); c.setUint16(28, nm.length, true); c.setUint32(42, off, true);
    central.push(new Uint8Array(c.buffer), nm);
    off += 30 + nm.length + data.length;
  }
  const csize = central.reduce((a, b) => a + b.length, 0);
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, csize, true); e.setUint32(16, off, true);
  return new Blob([...parts, ...central, new Uint8Array(e.buffer)], { type: "model/3mf" });
}
