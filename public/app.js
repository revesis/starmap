(() => {
  'use strict';

  const canvas = document.getElementById('cosmos');
  const ctx = canvas.getContext('2d');
  const panel = document.getElementById('panel');
  const panelTitle = document.getElementById('panelTitle');
  const panelMeta = document.getElementById('panelMeta');
  const panelBody = document.getElementById('panelBody');
  const rootLabel = document.getElementById('rootLabel');
  const statsEl = document.getElementById('stats');
  const legendEl = document.getElementById('legend');
  const searchEl = document.getElementById('search');
  const soundToggleEl = document.getElementById('soundToggle');
  const handToggleEl = document.getElementById('handToggle');
  const handPreviewEl = document.getElementById('handPreview');
  const handCanvasEl = document.getElementById('handCanvas');
  const teleDotEl = document.getElementById('teleDot');
  const teleModeEl = document.getElementById('teleMode');
  const teleCamEl = document.getElementById('teleCam');
  const telePtrEl = document.getElementById('telePtr');
  const teleZoomEl = document.getElementById('teleZoom');
  const teleHdgEl = document.getElementById('teleHdg');
  const teleLockEl = document.getElementById('teleLock');
  let pointerScreen = null;
  let lastHoveredId = null;
  let lastTelemetryAt = 0;
  let handsEnabled = false;
  let handCursor = null; // { x, y } normalized 0..1, from camera hand tracking
  let handLandmarks = []; // 21 key points per hand (mirrored, normalized 0..1), drawn on the main canvas

  let audioEnabled = false;
  // Fraction of files touched by the latest commit — a continuous 0..1 aggregate even though each
  // file's own `touched` is a boolean. Drives both audio.js's ambient drone and the wave-ripple
  // strength in draw(); recomputed on load and again after every refreshTouchedFiles poll.
  let avgEntropy = 0;
  function recomputeAvgEntropy() {
    return nodes.length ? nodes.reduce((s, n) => s + (n.touched ? 1 : 0), 0) / nodes.length : 0;
  }

  // ---- Mobile onboarding: prompt touch devices to go landscape + fullscreen ----
  const isTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0;

  // Re-enterable: a native permission dialog (e.g. the camera prompt for gestures) can kick
  // the page out of fullscreen/landscape on some mobile browsers, so this gets called again
  // after such prompts resolve, not just once from the onboarding gate.
  async function enterImmersiveMode() {
    if (!isTouch) return;
    const el = document.documentElement;
    try {
      if (el.requestFullscreen) await el.requestFullscreen();
      else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
    } catch {
      // some browsers (e.g. iOS Safari) don't support the Fullscreen API — safe to ignore
    }
    try {
      if (screen.orientation && screen.orientation.lock) await screen.orientation.lock('landscape');
    } catch {
      // some browsers don't support locking orientation — safe to ignore
    }
  }

  (function setupMobileGate() {
    const gate = document.getElementById('mobileGate');
    if (!gate || !isTouch) return;
    gate.classList.add('show');

    const hide = () => gate.classList.remove('show');
    document.getElementById('gateSkip').addEventListener('click', hide);
    document.getElementById('gateEnter').addEventListener('click', async () => {
      await enterImmersiveMode();
      hide();
    });
  })();

  let nodes = [];
  let edges = [];
  let gitRepo = false;
  let nodeById = new Map();
  let edgeKeys = new Set(); // "source=>target" for edges already added, so refresh-time merges can dedupe cheaply
  let chainSprings = []; // {a, b} pred/succ pairs for degree-2 chain nodes — see rebuildChainSprings
  let clusterCenters = new Map(); // dir -> {x, y}, persisted across refreshes so new files in a known dir join it
  let clusterR = 260;

  // View transform: world coords <-> screen coords (CSS pixel space, matching mouse events and canvas size units)
  // rotation: view rotation angle (radians), 0 = normal orientation
  const view = { x: 0, y: 0, scale: 1, rotation: 0 };
  let cssW = window.innerWidth;
  let cssH = window.innerHeight;

  function resize() {
    cssW = window.innerWidth;
    cssH = window.innerHeight;
    canvas.width = cssW * devicePixelRatio;
    canvas.height = cssH * devicePixelRatio;
    canvas.style.width = cssW + 'px';
    canvas.style.height = cssH + 'px';
  }
  window.addEventListener('resize', resize);
  resize();

  function worldToScreen(x, y) {
    const dx = x - view.x;
    const dy = y - view.y;
    const cos = Math.cos(view.rotation);
    const sin = Math.sin(view.rotation);
    const rx = dx * cos - dy * sin;
    const ry = dx * sin + dy * cos;
    return [rx * view.scale + cssW / 2, ry * view.scale + cssH / 2];
  }
  function screenToWorld(sx, sy) {
    const dx = (sx - cssW / 2) / view.scale;
    const dy = (sy - cssH / 2) / view.scale;
    const cos = Math.cos(view.rotation);
    const sin = Math.sin(view.rotation);
    // inverse rotation (rotate by -rotation)
    const rx = dx * cos + dy * sin;
    const ry = -dx * sin + dy * cos;
    return [rx + view.x, ry + view.y];
  }
  // Given a world point and the screen position it should appear at under the CURRENT
  // scale/rotation, solve for the view.x/y that makes that true. Used by two-finger/two-hand
  // gestures: anchor a world point (captured at gesture start) to the moving screen midpoint,
  // so spreading/rotating zooms+rotates around it AND dragging both points together pans.
  function solveViewOffsetForAnchor(worldX, worldY, screenX, screenY) {
    const dx = (screenX - cssW / 2) / view.scale;
    const dy = (screenY - cssH / 2) / view.scale;
    const cos = Math.cos(view.rotation);
    const sin = Math.sin(view.rotation);
    const rx = dx * cos + dy * sin;
    const ry = -dx * sin + dy * cos;
    return [worldX - rx, worldY - ry];
  }
  // Convert a "screen pixel offset" into the corresponding world-coordinate offset,
  // used for drag-panning (accounts for rotation)
  function screenDeltaToWorld(ddx, ddy) {
    const cos = Math.cos(view.rotation);
    const sin = Math.sin(view.rotation);
    return [
      (ddx * cos + ddy * sin) / view.scale,
      (-ddx * sin + ddy * cos) / view.scale,
    ];
  }

  // Gravity mass, reframed after the "where does mass actually come from" tangent: a proton's
  // mass comes mostly from the internal motion/binding energy of its quarks, not from its own
  // size or how many other particles orbit it. Kept as two separate components rather than one
  // formula, computed on demand from the node's own stored fields (radius/outDegree/changeRatio)
  // rather than cached — cheap to recompute, and avoids yet another derived field that can drift
  // out of sync with its inputs (see the intensity staleness gap noted elsewhere). Both are
  // exposed separately in case something other than total mass wants just one of them later.
  function computeStructuralMass(n) {
    // "binding energy": how entangled this file's own internals are with other code (outDegree —
    // how many things it imports), plus a small radius baseline so an isolated file isn't massless
    return n.radius + (n.outDegree || 0) * 6;
  }
  function computeKineticMass(n) {
    // "kinetic energy": how much of this file's own content is currently being rewritten
    return (n.changeRatio || 0) * 40;
  }
  function computeMass(n) {
    return computeStructuralMass(n) + computeKineticMass(n);
  }

  // Mass only matters relative to the rest of the graph — an absolute value would let a handful of
  // outlier files (huge outDegree, mid-rewrite) dominate the physics via a massive inertia swing.
  // massFactor() is what step() actually divides force by; clamped so no particle becomes either
  // uncontrollably twitchy (near-zero mass) or completely inert (way-above-average mass).
  let avgMass = 1;
  function recomputeAvgMass() {
    return nodes.length ? nodes.reduce((s, n) => s + n.mass, 0) / nodes.length : 1;
  }
  const MASS_FACTOR_MIN = 0.5;
  const MASS_FACTOR_MAX = 3;
  function massFactor(n) {
    return Math.min(MASS_FACTOR_MAX, Math.max(MASS_FACTOR_MIN, n.mass / (avgMass || 1)));
  }

  // Repulsion's "charge" is deliberately NOT mass — mass (via outDegree) is how gravity decides
  // how hard a hub node pulls its neighbors in, and reusing it for repulsion too meant a
  // heavily-imported hub's repulsion scaled up right along with its gravity, flinging every one of
  // its (otherwise light) neighbors away violently once they crossed into the repulsion zone. Charge
  // is just the particle's own radius: independent of how many edges touch it, so a hub with a huge
  // outDegree but an ordinary file size repels its neighbors the same as anyone else its size would.
  // This does give up the exact "repulsion == gravity at contact" equilibrium from before — the
  // crossing point is no longer guaranteed to land precisely on minDist for every pair — but actual
  // overlap is still resolved exactly by the collision impulse + position correction pass, so a
  // slightly-off equilibrium just means "settles a few px off contact," not "doesn't settle."
  function charge(n) {
    return n.radius;
  }

  // 0..1 render scale for a particle's spawn-in/despawn-out animation (see spawnIncomingNodes and
  // despawnNode); 0 means "don't draw it at all". A plain existing particle always returns 1.
  function nodePresence(n, tMs) {
    if (n.spawnAt && tMs < n.spawnAt) return 0;
    if (n.spawnDoneAt && tMs < n.spawnDoneAt) {
      return Math.max(0, Math.min(1, (tMs - n.spawnAt) / NEW_FILE_SPAWN_MS));
    }
    if (n.removeStartAt) {
      return Math.max(0, Math.min(1, 1 - (tMs - n.removeStartAt) / REMOVE_FADE_MS));
    }
    return 1;
  }

  // Periodically re-scans (via /api/refresh) and checks whether each particle just entered or
  // left "touched by the latest commit" (a plain boolean now — see computeTouchedByLastCommit in
  // src/graph.js — not a graded score, so there's no level to bucket, just a flip to flash on).
  // Any file the current node list doesn't know about yet is handed to spawnIncomingNodes as a
  // batch, since new files tend to arrive in bursts (a save-all, a generated batch of files, etc.)
  // rather than one at a time; anything that dropped out of the fresh scan is despawned the same way.
  const REFRESH_INTERVAL_MS = 20000;
  const TOUCH_FLASH_MS = 700;
  const MAX_BATCH_PLUCKS = 6; // cap concurrent arrival/touch sounds so a burst of files isn't a chord
  let plucksThisBatch = 0;
  function throttledPluck(n) {
    if (!audioEnabled || plucksThisBatch >= MAX_BATCH_PLUCKS) return;
    plucksThisBatch++;
    window.CosmosAudio && window.CosmosAudio.pluck(n);
  }
  async function refreshTouchedFiles() {
    try {
      const res = await fetch('/api/refresh', { method: 'POST' });
      const data = await res.json();
      plucksThisBatch = 0;
      const freshIds = new Set(data.nodes.map((raw) => raw.id));
      const incoming = [];
      for (const updated of data.nodes) {
        const n = nodeById.get(updated.id);
        if (!n) { incoming.push(updated); continue; }
        n.changeRatio = updated.changeRatio;
        n.mass = computeMass(n);
        n.dirty = updated.dirty;
        n.dirtyChangeRatio = updated.dirtyChangeRatio;
        if (updated.touched !== n.touched) {
          n.touched = updated.touched;
          n.flashUntil = performance.now() + TOUCH_FLASH_MS;
          throttledPluck(n);
        }
      }
      if (incoming.length) spawnIncomingNodes(incoming, data.edges);
      for (const n of nodes) {
        if (!n.removeStartAt && !freshIds.has(n.id)) despawnNode(n);
      }
      avgEntropy = recomputeAvgEntropy();
      avgMass = recomputeAvgMass();
      if (audioEnabled) window.CosmosAudio && window.CosmosAudio.updateEntropy(avgEntropy);
    } catch {
      // a failed refresh just means we try again next interval
    }
  }

  // New files arrive as a batch: give each a staggered entrance (grows in over NEW_FILE_SPAWN_MS,
  // starting NEW_FILE_STAGGER_MS after the previous one) instead of popping in all at once, and
  // wire up any edges that now connect two known nodes. Existing-node edges were already added at
  // load time, so only edges touching the new batch can possibly be missing.
  const NEW_FILE_STAGGER_MS = 60;
  const NEW_FILE_SPAWN_MS = 900;
  function spawnIncomingNodes(rawNodes, allEdges) {
    const now = performance.now();
    rawNodes.forEach((raw, i) => {
      const c = clusterCenterFor(raw.dir);
      const jitter = 120;
      const spawnAt = now + i * NEW_FILE_STAGGER_MS;
      const n = {
        ...raw,
        x: c.x + (Math.random() - 0.5) * jitter,
        y: c.y + (Math.random() - 0.5) * jitter,
        vx: 0,
        vy: 0,
        cx: c.x,
        cy: c.y,
        fixed: false,
        phase: Math.random() * Math.PI * 2,
        mass: computeMass(raw),
        flashUntil: 0,
        spawnAt,
        spawnDoneAt: spawnAt + NEW_FILE_SPAWN_MS,
      };
      nodes.push(n);
      nodeById.set(n.id, n);
      setTimeout(() => throttledPluck(n), i * NEW_FILE_STAGGER_MS);
    });

    for (const e of allEdges) {
      const key = e.source + '=>' + e.target;
      if (edgeKeys.has(key)) continue;
      const s = nodeById.get(e.source);
      const t = nodeById.get(e.target);
      if (!s || !t) continue;
      edgeKeys.add(key);
      edges.push(e);
      s.degree += 1;
      s.outDegree += 1;
      s.mass = computeMass(s);
      t.degree += 1;
      t.inDegree += 1;
    }

    rebuildChainSprings();
    rootLabel.textContent = `${nodes.length} particles · ${edges.length} strings${gitRepo ? ' · git connected' : ''}`;
  }

  // A file no longer in the scan (deleted, or moved so its old path vanished) shrinks out over
  // REMOVE_FADE_MS — the mirror image of spawnIncomingNodes' grow-in — then is actually removed
  // from nodes/edges. It keeps taking part in the physics simulation while shrinking so it
  // doesn't visually "freeze" mid-collapse.
  const REMOVE_FADE_MS = 700;
  function despawnNode(n) {
    n.removeStartAt = performance.now();
    n.removeDoneAt = n.removeStartAt + REMOVE_FADE_MS;
    setTimeout(() => removeNode(n.id), REMOVE_FADE_MS);
  }
  // A node with exactly one incoming and one outgoing edge sits on an import "chain" (A -> B -> C).
  // Bond-angle stiffness in real molecules keeps a chain extended instead of letting it coil up; the
  // cheap way to fake that without ever computing an actual angle is the law-of-cosines trick used by
  // rope/cloth sims: if both A-B and B-C are held near SPRING_LEN, their 1-3 distance A-C is exactly
  // 2*SPRING_LEN only when the A-B-C angle is a straight 180 degrees, so adding an ordinary spring
  // straight from A to C with that rest length pulls the chain toward "straightened" for free.
  function rebuildChainSprings() {
    const predOf = new Map();
    const succOf = new Map();
    for (const e of edges) {
      predOf.set(e.target, (predOf.get(e.target) || []).concat(e.source));
      succOf.set(e.source, (succOf.get(e.source) || []).concat(e.target));
    }
    chainSprings = [];
    for (const n of nodes) {
      if (n.inDegree !== 1 || n.outDegree !== 1) continue;
      const a = predOf.get(n.id)[0];
      const b = succOf.get(n.id)[0];
      if (a === b) continue; // a 2-cycle (A <-> B) isn't a chain, it's a loop back on itself
      chainSprings.push({ a, b });
    }
  }

  function removeNode(id) {
    const idx = nodes.findIndex((n) => n.id === id);
    if (idx === -1) return;
    nodes.splice(idx, 1);
    nodeById.delete(id);
    for (let i = edges.length - 1; i >= 0; i--) {
      const e = edges[i];
      if (e.source !== id && e.target !== id) continue;
      edgeKeys.delete(e.source + '=>' + e.target);
      const s = nodeById.get(e.source);
      const t = nodeById.get(e.target);
      if (s) { s.degree -= 1; s.outDegree -= 1; s.mass = computeMass(s); }
      if (t) { t.degree -= 1; t.inDegree -= 1; }
      edges.splice(i, 1);
    }
    rebuildChainSprings();
    if (selectedId === id) {
      selectedId = null;
      panel.classList.remove('open');
    }
    if (hoveredId === id) hoveredId = null;
    rootLabel.textContent = `${nodes.length} particles · ${edges.length} strings${gitRepo ? ' · git connected' : ''}`;
  }

  // A dir's cluster center is created once and kept for the life of the page, so a file arriving
  // later in the same directory (see spawnIncomingNodes) joins its existing nebula instead of
  // getting a brand-new one.
  function clusterCenterFor(dir) {
    if (!clusterCenters.has(dir)) {
      const angle = Math.random() * Math.PI * 2;
      clusterCenters.set(dir, { x: Math.cos(angle) * clusterR, y: Math.sin(angle) * clusterR });
    }
    return clusterCenters.get(dir);
  }

  // ---- Layout: cluster into per-directory "nebulae", force-directed within each cluster ----
  function initLayout() {
    const dirs = [...new Set(nodes.map((n) => n.dir))];
    clusterCenters = new Map();
    clusterR = 260 * Math.max(1, Math.sqrt(dirs.length));
    dirs.forEach((d, i) => {
      const angle = (i / dirs.length) * Math.PI * 2;
      clusterCenters.set(d, { x: Math.cos(angle) * clusterR, y: Math.sin(angle) * clusterR });
    });

    for (const n of nodes) {
      const c = clusterCenterFor(n.dir);
      const jitter = 120;
      n.x = c.x + (Math.random() - 0.5) * jitter;
      n.y = c.y + (Math.random() - 0.5) * jitter;
      n.vx = 0;
      n.vy = 0;
      n.cx = c.x;
      n.cy = c.y;
      n.fixed = false;
      n.phase = Math.random() * Math.PI * 2;
      n.mass = computeMass(n);
      n.flashUntil = 0;
    }
  }

  // Uniform grid for approximate inter-particle repulsion (avoids O(n^2))
  function buildGrid(cellSize) {
    const grid = new Map();
    for (const n of nodes) {
      if (isHistoryHidden(n)) continue;
      const gx = Math.floor(n.x / cellSize);
      const gy = Math.floor(n.y / cellSize);
      const key = gx + ',' + gy;
      let arr = grid.get(key);
      if (!arr) grid.set(key, (arr = []));
      arr.push(n);
    }
    return grid;
  }

  function step() {
    const cellSize = 80;
    const grid = buildGrid(cellSize);
    const REPULSE_DECAY_FRAC = 0.18; // decay length as a fraction of a pair's combined radii — short, for a steep Pauli-exclusion-style "wall" right at contact
    const REPULSE_K = 5; // charge-based repulsion coefficient — see charge() below
    const GRAVITY = 15; // real mass-based attraction, layered on top of REPULSE (see below)
    const SPRING = 0.02;
    const SPRING_LEN = 70;
    const CHAIN_SPRING_LEN = SPRING_LEN * 2; // law-of-cosines straight-chain distance, see rebuildChainSprings
    const DAMPING = 0.82;
    const DRAG_THRESHOLD = 2; // speeds at/below this are completely untouched — normal motion keeps its exact feel
    const DRAG_K = 1; // above DRAG_THRESHOLD, the excess speed gets squashed toward an asymptote of DRAG_THRESHOLD + 1/DRAG_K
    const CROWD_K = 0.08; // how hard local crowding damps extra — see crowdDamping below

    // Repulsion + gravity: only compare within the same cell and neighboring cells.
    // Each unordered pair (n, other) is computed exactly once — n.id < other.id, rather than once
    // per node as before — and the result applied to BOTH sides via Newton's third law (equal and
    // opposite). The old per-node version silently redid every movable-movable interaction twice
    // (once from each side, since both nodes' own loops independently rediscovered the same pair);
    // this halves that loop's cost with no change to the resulting forces. Accumulate into scratch
    // fields on the node itself rather than a side Map — cheap to add/reset, no per-frame lookup.
    for (const n of nodes) {
      n._fx = 0;
      n._fy = 0;
      n._neighborCount = 0; // how many other particles are within interaction range right now — see crowdDamping below
    }
    for (const n of nodes) {
      if (isHistoryHidden(n)) continue;
      const gx = Math.floor(n.x / cellSize);
      const gy = Math.floor(n.y / cellSize);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const arr = grid.get((gx + dx) + ',' + (gy + dy));
          if (!arr) continue;
          for (const other of arr) {
            if (n.id >= other.id) continue; // dedup: this pair is only ever processed from the smaller-id side
            let ddx = n.x - other.x;
            let ddy = n.y - other.y;
            let distSq = ddx * ddx + ddy * ddy;
            if (distSq < 1) distSq = 1;
            const dist = Math.sqrt(distSq);
            if (dist > cellSize * 1.5) continue;
            n._neighborCount++;
            other._neighborCount++;
            // Repulsion is exponential-in-overlap (Born-Mayer style), not 1/r^2 (Coulomb-style):
            // it's finite everywhere, never infinite even fully overlapped, so dragging one particle
            // directly onto another can't spike the force to an unbounded ceiling in a single frame.
            //
            // Its peak strength is charge-based (see charge() above), not mass-based — deliberately
            // decoupled from gravity's mass scaling, so a heavily-imported hub node doesn't also
            // repel every neighbor harder just because it has a big outDegree.
            //
            // No hard cutoff at contact: a hard "overlap <= 0 -> exactly 0" boundary was tried and
            // caused a real oscillation — gravity (always active within range) keeps pulling a pair
            // back together, they cross into overlap, the hard cutoff means repulsion jumps from 0
            // straight to a nonzero value right at that boundary, which is often enough to overshoot
            // back OUT of overlap, where repulsion snaps back to 0 and gravity pulls them right back
            // in again — a sustained attract/kick/attract/kick cycle, worse for edge-connected pairs
            // (the spring keeps re-injecting them) but present even for unconnected ones (gravity
            // alone is enough to keep re-triggering it). A smooth exponential tail has no such jump:
            // it decays continuously to a negligible-but-nonzero value past contact, so there's
            // nothing for gravity to "win against" suddenly — the transition is gradual either way.
            const minDist = n.radius + other.radius;
            const overlap = minDist - dist; // > 0 once clouds overlap, < 0 while still apart
            const decayLen = minDist * REPULSE_DECAY_FRAC;
            const force = REPULSE_K * charge(n) * charge(other) * Math.exp(overlap / decayLen);
            // Real gravity, F = G*m1*m2/r² — unlike the gravity-well grid warp (a pure visual
            // effect that never touches particle positions), this actually pulls particles
            // toward each other, scaled by BOTH particles' massFactor. Kept to the same
            // neighbor-only range as repulsion above (not a true O(n²) all-pairs force).
            const g = (GRAVITY * massFactor(n) * massFactor(other)) / distSq;
            // Net force along the n->other axis (ddx/ddy point from other to n): +force pushes n
            // away from other, -g pulls n toward other. other's own share is exactly the opposite.
            const pairFx = (ddx / dist) * (force - g);
            const pairFy = (ddy / dist) * (force - g);
            n._fx += pairFx;
            n._fy += pairFy;
            other._fx -= pairFx;
            other._fy -= pairFy;
          }
        }
      }
    }
    // Nebula centroids: each top-level directory's CURRENT center of mass, recomputed fresh every
    // frame — cheap, since the number of directories is small (one extra O(n) pass over nodes,
    // then O(k²) over directories). This replaces the old n.cx/n.cy, which was a single point
    // frozen at layout time (n.cx/n.cy are now spawn-placement-only, see clusterCenterFor). Two
    // things are built from it below: COHESION (keeps a nebula's own members gathered around
    // wherever the group actually is right now, instead of a fixed anchor) and CLUSTER_GRAVITY
    // (real gravity BETWEEN nebulae, treating each one as a single point mass at its centroid).
    const clusterMass = new Map(); // dir -> total massFactor
    const clusterSum = new Map(); // dir -> mass-weighted position sum
    for (const n of nodes) {
      if (isHistoryHidden(n)) continue;
      const cmf = massFactor(n);
      clusterMass.set(n.dir, (clusterMass.get(n.dir) || 0) + cmf);
      const sum = clusterSum.get(n.dir) || { x: 0, y: 0 };
      sum.x += n.x * cmf;
      sum.y += n.y * cmf;
      clusterSum.set(n.dir, sum);
    }
    const clusterCentroid = new Map(); // dir -> {x, y}
    for (const [dir, mass] of clusterMass) {
      const sum = clusterSum.get(dir);
      clusterCentroid.set(dir, { x: sum.x / mass, y: sum.y / mass });
    }

    const COHESION = 0.004; // same strength as the old CENTER_PULL, now aimed at a live centroid instead of a frozen point
    // No orbiting: no tangential velocity is ever injected between nebulae, only radial pull, so
    // combined with the existing per-frame DAMPING, distant nebulae drift straight toward each
    // other and eventually merge into one packed clump over time — that collapse is the intended
    // end state, not something to be corrected later.
    const CLUSTER_GRAVITY = 40;
    const dirs = [...clusterMass.keys()];
    const clusterAccel = new Map(); // dir -> acceleration contributed by every OTHER nebula
    for (const dir of dirs) clusterAccel.set(dir, { x: 0, y: 0 });
    for (let i = 0; i < dirs.length; i++) {
      for (let j = i + 1; j < dirs.length; j++) {
        const dirA = dirs[i], dirB = dirs[j];
        const a = clusterCentroid.get(dirA), b = clusterCentroid.get(dirB);
        const ddx = b.x - a.x, ddy = b.y - a.y;
        let distSq = ddx * ddx + ddy * ddy;
        if (distSq < 1) distSq = 1;
        const dist = Math.sqrt(distSq);
        const massA = clusterMass.get(dirA), massB = clusterMass.get(dirB);
        const g = (CLUSTER_GRAVITY * massA * massB) / distSq;
        // Acceleration, not force: divide by each side's OWN total mass, same F=ma as everywhere
        // else, and apply it uniformly to every member regardless of that member's individual
        // mass — the equivalence-principle analog of a uniform external field, so a whole nebula
        // drifts together instead of its heavier files lagging behind its lighter ones.
        const accA = clusterAccel.get(dirA);
        accA.x += (ddx / dist) * (g / massA);
        accA.y += (ddy / dist) * (g / massA);
        const accB = clusterAccel.get(dirB);
        accB.x -= (ddx / dist) * (g / massB);
        accB.y -= (ddy / dist) * (g / massB);
      }
    }

    for (const n of nodes) {
      if (n.fixed || isHistoryHidden(n)) continue;
      let fx = n._fx, fy = n._fy;
      // pull back toward its own nebula's live centroid (cohesion), not a fixed anchor
      const centroid = clusterCentroid.get(n.dir);
      if (centroid) {
        fx += (centroid.x - n.x) * COHESION;
        fy += (centroid.y - n.y) * COHESION;
      }
      // F=ma: the same net force nudges a heavier (more internally entangled/active) particle
      // less than a lighter one
      const mf = massFactor(n);
      // Cluster-gravity acceleration is uniform per nebula (see above) — scale it back up by this
      // node's own mf so it survives the /mf division below unchanged, same trick used to fold
      // any acceleration into this fx/mf pipeline.
      const accel = clusterAccel.get(n.dir);
      if (accel) {
        fx += accel.x * mf;
        fy += accel.y * mf;
      }
      // Local crowding damping: the more neighbors currently within interaction range, the "thicker"
      // the local medium feels — a busy, many-body cluster is exactly where all these forces
      // compound the most, so it's also where movement should feel the most damped/viscous, not
      // move at the same speed as an isolated pair drifting in open space. 1/(1+CROWD_K*neighborCount)
      // is barely noticeable with a couple of neighbors and increasingly aggressive in a dense knot.
      const crowdDamping = 1 / (1 + CROWD_K * n._neighborCount);
      n.vx = (n.vx + fx / mf) * DAMPING * crowdDamping;
      n.vy = (n.vy + fy / mf) * DAMPING * crowdDamping;
    }

    // Collisions: when two particles actually overlap, exchange velocity via the impulse-
    // momentum theorem (F*dt = m*dv) instead of just letting the continuous repulsion above push
    // them apart. Unlike repulsion/gravity (each node independently computes its own force),
    // this modifies both sides of a pair at once, so each unordered pair is resolved exactly once
    // per pass (the `n.id >= other.id` check) rather than once per node. A .fixed particle
    // (user-dragged) is treated as infinite mass — it can still be collided with, but never gets
    // knocked around.
    //
    // A single pass over all pairs doesn't converge once many particles are touching at the same
    // time: fixing pair (A,B) can re-disturb pair (B,C) that was already resolved earlier in the
    // same pass, and the more simultaneous contacts a cluster has, the worse that residual gets —
    // which is exactly why "more particles piling up" made the oscillation come back even with a
    // near-zero RESTITUTION. Running several relaxation passes per frame (Gauss-Seidel style) lets
    // that residual settle down instead of carrying into the next frame.
    //
    const RESTITUTION = 0.05; // 1 = perfectly elastic bounce, 0 = particles just stop dead-on — near-0 so contact actually absorbs the closing speed gravity/center-pull keep feeding in, instead of bouncing it back into another oscillation cycle
    const COLLISION_ITERATIONS = 4;

    // Pass 1 — velocity only. Repeated resolution converges here because each pass drives the
    // closing speed of a pair toward zero (bounded by RESTITUTION), so more iterations just means
    // "settle the whole contact network more thoroughly," never "push harder."
    for (let iter = 0; iter < COLLISION_ITERATIONS; iter++) {
      for (const n of nodes) {
        if (isHistoryHidden(n)) continue;
        const gx = Math.floor(n.x / cellSize);
        const gy = Math.floor(n.y / cellSize);
        for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            const arr = grid.get((gx + dx) + ',' + (gy + dy));
            if (!arr) continue;
            for (const other of arr) {
              if (other === n || n.id >= other.id || (n.fixed && other.fixed)) continue;
              const ddx = other.x - n.x;
              const ddy = other.y - n.y;
              const minDist = n.radius + other.radius;
              const distSq = ddx * ddx + ddy * ddy;
              if (distSq >= minDist * minDist || distSq < 1e-6) continue;
              const dist = Math.sqrt(distSq);
              const nx = ddx / dist, ny = ddy / dist; // collision normal, n -> other
              const vn = (other.vx - n.vx) * nx + (other.vy - n.vy) * ny; // closing speed along normal
              if (vn >= 0) continue; // already moving apart

              const invM1 = n.fixed ? 0 : 1 / massFactor(n);
              const invM2 = other.fixed ? 0 : 1 / massFactor(other);
              const invMSum = invM1 + invM2;
              if (invMSum <= 0) continue; // both fixed

              const j = (-(1 + RESTITUTION) * vn) / invMSum;
              if (invM1 > 0) { n.vx -= j * invM1 * nx; n.vy -= j * invM1 * ny; }
              if (invM2 > 0) { other.vx += j * invM2 * nx; other.vy += j * invM2 * ny; }
            }
          }
        }
      }
    }

    // Pass 2 — position correction, kept entirely separate from the velocity pass above and run a
    // small fixed number of times. Unlike velocity resolution, pushing positions apart has no
    // built-in damping: a particle overlapping several neighbors at once
    // gets nudged by each pair independently, and letting that compound across up to 20 dynamic
    // iterations was exactly what turned a tightly packed cluster into a single-frame "explosion."
    // MAX_POSITION_CORRECTION caps how far any *one* pair-resolution can push in a single
    // application (the standard fix real physics engines use, e.g. Box2D's b2_maxLinearCorrection)
    // — deep overlaps just take a couple more frames to fully separate instead of being shoved out
    // all at once.
    const POSITION_CORRECTION = 0.2; // fraction of overlap depth pushed apart directly, per pass
    const MAX_POSITION_CORRECTION = 4; // px — hard ceiling on a single pair's push-apart distance per pass
    const POSITION_ITERATIONS = 2;
    for (let iter = 0; iter < POSITION_ITERATIONS; iter++) {
      for (const n of nodes) {
        if (isHistoryHidden(n)) continue;
        const gx = Math.floor(n.x / cellSize);
        const gy = Math.floor(n.y / cellSize);
        for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            const arr = grid.get((gx + dx) + ',' + (gy + dy));
            if (!arr) continue;
            for (const other of arr) {
              if (other === n || n.id >= other.id || (n.fixed && other.fixed)) continue;
              const ddx = other.x - n.x;
              const ddy = other.y - n.y;
              const minDist = n.radius + other.radius;
              const distSq = ddx * ddx + ddy * ddy;
              if (distSq >= minDist * minDist || distSq < 1e-6) continue;
              const dist = Math.sqrt(distSq);
              const nx = ddx / dist, ny = ddy / dist;
              const overlap = minDist - dist;
              if (overlap <= 0) continue;

              const invM1 = n.fixed ? 0 : 1 / massFactor(n);
              const invM2 = other.fixed ? 0 : 1 / massFactor(other);
              const invMSum = invM1 + invM2;
              if (invMSum <= 0) continue;

              const totalCorrection = Math.min(overlap * POSITION_CORRECTION, MAX_POSITION_CORRECTION);
              const corr = totalCorrection / invMSum;
              if (invM1 > 0) { n.x -= corr * invM1 * nx; n.y -= corr * invM1 * ny; }
              if (invM2 > 0) { other.x += corr * invM2 * nx; other.y += corr * invM2 * ny; }
            }
          }
        }
      }
    }

    // Springs: pull dependency-connected nodes closer together
    if (true) {
      for (const e of edges) {
        const s = nodeById.get(e.source);
        const t = nodeById.get(e.target);
        if (!s || !t) continue;
        if (isHistoryHidden(s) || isHistoryHidden(t)) continue;
        let dx = t.x - s.x;
        let dy = t.y - s.y;
        let dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const diff = (dist - SPRING_LEN) * SPRING;
        const fx = (dx / dist) * diff;
        const fy = (dy / dist) * diff;
        if (!s.fixed) { s.vx += fx / massFactor(s); s.vy += fy / massFactor(s); }
        if (!t.fixed) { t.vx -= fx / massFactor(t); t.vy -= fy / massFactor(t); }
      }
    }

    // Chain stiffness ("bond angle" approximation): straighten out A -> B -> C import chains by
    // springing A directly to C at CHAIN_SPRING_LEN, instead of letting them coil up under
    // repulsion/gravity alone — see rebuildChainSprings for why this rest length works.
    if (false) {
      for (const cs of chainSprings) {
        const a = nodeById.get(cs.a);
        const b = nodeById.get(cs.b);
        if (!a || !b) continue;
        if (isHistoryHidden(a) || isHistoryHidden(b)) continue;
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const diff = (dist - CHAIN_SPRING_LEN) * SPRING;
        const fx = (dx / dist) * diff;
        const fy = (dy / dist) * diff;
        if (!a.fixed) { a.vx += fx / massFactor(a); a.vy += fy / massFactor(a); }
        if (!b.fixed) { b.vx -= fx / massFactor(b); b.vy -= fy / massFactor(b); }
      }
    }

    // Position integration, plus the speed-dependent drag below — the old hard MAX_SPEED clamp
    // (a flat ceiling with a "big bang" grace period before it switched on) was removed in favor
    // of that drag: a continuous, soft ceiling reads better than a flat cutoff, and doesn't need a
    // separate exemption window for the initial explosive spread-out.
    for (const n of nodes) {
      if (n.fixed || isHistoryHidden(n)) continue;
      let speed = Math.hypot(n.vx, n.vy);

      // Speed-dependent drag, applied only to the PORTION of speed above DRAG_THRESHOLD: normal
      // motion (at/below the threshold) is completely untouched, so this can't be felt as sluggish
      // during ordinary panning/settling. Only the excess above the threshold gets squashed by
      // 1/(1+DRAG_K*excess) — a soft ceiling, not a hard clamp, so however "离谱" the excess speed
      // is, the corrected total speed asymptotically approaches DRAG_THRESHOLD + 1/DRAG_K rather
      // than growing without bound (a runaway collision cascade in a dense cluster) or snapping to
      // one fixed number the instant a hard cap is crossed.
      if (speed > DRAG_THRESHOLD) {
        const excess = speed - DRAG_THRESHOLD;
        const dampedExcess = excess / (1 + DRAG_K * excess);
        const newSpeed = DRAG_THRESHOLD + dampedExcess;
        const scale = newSpeed / speed;
        n.vx *= scale;
        n.vy *= scale;
        speed = newSpeed;
      }

      n.x += n.vx;
      n.y += n.vy;
    }
  }

  // ---- Rendering: draw particles as "photons" ----
  // intensity 0..1: the more calls, the brighter/more saturated the color (particle side: higher energy = brighter)
  function intensityRGB(hex, intensity) {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    const t = 0.35 + intensity * 0.65;
    const mix = (c) => Math.round(c * t + 255 * (1 - t) * 0.15);
    return [mix(r), mix(g), mix(b)];
  }
  function colorWithIntensity(hex, intensity) {
    const [r, g, b] = intensityRGB(hex, intensity);
    return `rgb(${r}, ${g}, ${b})`;
  }
  // Photon core: mix in some white light — the "heavier" (more-called) a particle, the whiter-hot its core
  function coreColor(hex, intensity) {
    const [r, g, b] = intensityRGB(hex, intensity);
    const w = 0.35 + intensity * 0.35;
    const mix = (c) => Math.round(c * (1 - w) + 255 * w);
    return `rgb(${mix(r)}, ${mix(g)}, ${mix(b)})`;
  }

  let selectedId = null;
  let hoveredId = null;

  // ---- Time dial: scrub a semicircular arc to view which files a past commit touched, instead
  // of only ever showing the latest commit. History is loaded windowed/lazily (not the whole git
  // log up front) — an initial window on first touch of the arc, then an older window fetched on
  // demand as the drag reaches the window's oldest edge. `historyTouched` overrides the display
  // (not the underlying live n.touched/n.changeRatio) while a past commit is selected.
  let historyWindow = []; // commits, newest first: {sha, time, files:[{rel,lines}]}
  let historyHasMore = false;
  let historyLoading = false;
  let historySelected = -1; // index into historyWindow, or -1 = live (not scrubbing history)
  let historyTouched = null; // Map<fileId, lines> for the selected commit, or null when live
  let historyExistingFiles = null; // Set<fileId> that existed as of the selected commit, or null when live
  let historyExistFetchTimer = null;
  let historyExistFetchSha = null; // guards against a slower, superseded fetch overwriting a newer one
  let draggingTime = false;

  // Pluck the string when a photon reaches its target particle along a dependency edge;
  // throttled so a dense call graph doesn't get noisy
  const lastArrivalPluck = new Map();
  function triggerArrivalPluck(node) {
    const now = performance.now();
    const last = lastArrivalPluck.get(node.id) || 0;
    if (now - last < 220) return;
    lastArrivalPluck.set(node.id, now);
    window.CosmosAudio && window.CosmosAudio.pluck(node);
  }

  // ---- Gravity wells: a background spacetime grid that warps toward high-mass/dense areas ----
  // Uses massFactor() — the same relative-to-average, clamped mass measure the physics step uses
  // for inertia — instead of raw n.mass, so "mass" means one consistent thing everywhere rather
  // than an unbounded value here and a normalized one there.
  const GRAVITY_PULL_SCALE = 42000; // recalibrated for massFactor's ~0.5-3 range (was tuned for raw mass)
  let gravityWells = [];
  let gravityWellsTick = 0;
  function updateGravityWells() {
    // Re-pick the "gravity sources" (the highest-mass particles) every 30 frames instead of every frame
    if (gravityWellsTick % 30 === 0) {
      gravityWells = nodes.filter((n) => !isHistoryHidden(n)).sort((a, b) => massFactor(b) - massFactor(a)).slice(0, 40);
    }
    gravityWellsTick++;
  }

  // Returns the warped world point plus a "depth" scalar (how deep this point sits inside a
  // gravity well). Depth has no real coordinate behind it — see drawGravityGrid — it's only used
  // to fake a funnel by nudging the drawn point down the screen afterward.
  function warpPoint(px, py) {
    let dx = 0, dy = 0, depth = 0;
    for (const w of gravityWells) {
      const ddx = w.x - px;
      const ddy = w.y - py;
      const distSq = ddx * ddx + ddy * ddy + 500;
      const pull = Math.min((massFactor(w) * GRAVITY_PULL_SCALE) / distSq, 60);
      const dist = Math.sqrt(distSq);
      dx += (ddx / dist) * pull;
      dy += (ddy / dist) * pull;
      depth += pull;
    }
    return [px + dx, py + dy, Math.min(depth, 220)];
  }

  function drawGravityGrid() {
    updateGravityWells();
    if (!gravityWells.length) return;

    // Grid spacing in world coordinates adjusts with zoom, keeping on-screen density roughly constant
    const spacing = Math.max(24, 150 / view.scale);
    const segStep = spacing / 6;
    const [wxMin, wyMin] = screenToWorld(-40, -40);
    const [wxMax, wyMax] = screenToWorld(cssW + 40, cssH + 40);
    const startX = Math.floor(wxMin / spacing) * spacing;
    const startY = Math.floor(wyMin / spacing) * spacing;

    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(120,175,255,0.10)';

    // Pseudo-3D funnel: push points down the screen in proportion to how deep they sit inside a
    // gravity well, purely for the drawn line — this never touches world/particle coordinates.
    const FUNNEL_DEPTH = 0.8;

    for (let x = startX; x <= wxMax; x += spacing) {
      ctx.beginPath();
      let first = true;
      for (let y = startY; y <= wyMax; y += segStep) {
        const [wx, wy, depth] = warpPoint(x, y);
        const [sx, sy] = worldToScreen(wx, wy);
        const dsy = sy + depth * FUNNEL_DEPTH;
        if (first) { ctx.moveTo(sx, dsy); first = false; } else ctx.lineTo(sx, dsy);
      }
      ctx.stroke();
    }
    for (let y = startY; y <= wyMax; y += spacing) {
      ctx.beginPath();
      let first = true;
      for (let x = startX; x <= wxMax; x += segStep) {
        const [wx, wy, depth] = warpPoint(x, y);
        const [sx, sy] = worldToScreen(wx, wy);
        const dsy = sy + depth * FUNNEL_DEPTH;
        if (first) { ctx.moveTo(sx, dsy); first = false; } else ctx.lineTo(sx, dsy);
      }
      ctx.stroke();
    }
  }

  const WAVE_MAX_RINGS = 9; // concentric rings shown for a near-total rewrite of a file
  const POSITION_UNCERTAINTY_PX = 5; // max render-time positional fuzz for a touched particle

  function draw() {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#05060d';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);

    const dense = nodes.length > 1500;
    const t = performance.now() / 1000;

    if (!dense) drawGravityGrid();

    // Strings (dependencies): the line itself + a photon pulse traveling along it (particle side: energy transfers along the string)
    ctx.lineWidth = 1;
    for (const e of edges) {
      const s = nodeById.get(e.source);
      const tt = nodeById.get(e.target);
      if (!s || !tt) continue;
      if (historyExistingFiles && (!historyExistingFiles.has(s.id) || !historyExistingFiles.has(tt.id))) continue;
      const [sx, sy] = worldToScreen(s.x, s.y);
      const [tx, ty] = worldToScreen(tt.x, tt.y);
      ctx.strokeStyle = dense ? 'rgba(120,140,255,0.06)' : 'rgba(120,140,255,0.12)';
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(tx, ty);
      ctx.stroke();

      if (!dense) {
        if (e._phase === undefined) e._phase = Math.random();
        const p = (t * 0.15 + e._phase) % 1;
        const px = sx + (tx - sx) * p;
        const py = sy + (ty - sy) * p;
        ctx.beginPath();
        ctx.arc(px, py, 1.6, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(200,210,255,0.75)';
        ctx.fill();

        // Give the string a light pluck when the photon "arrives" at the target particle (sparse trigger, avoids noise)
        if (audioEnabled && e._prevP !== undefined && p < e._prevP) {
          triggerArrivalPluck(tt);
        }
        e._prevP = p;
      }
    }

    // Particles (files): drawn as "photons" — wave (touched files only) + halo + white-hot core
    for (const n of nodes) {
      // Skip entirely before a spawn-in starts or after a despawn-out finishes; otherwise scale
      // toward/away from zero radius rather than popping to full size or vanishing instantly.
      const presence = nodePresence(n, t * 1000);
      if (presence <= 0) continue;
      if (historyExistingFiles && !historyExistingFiles.has(n.id)) continue; // didn't exist yet as of the selected commit

      let [sx, sy] = worldToScreen(n.x, n.y);
      // Position fuzz for touched files: resampled fresh every frame with no memory (unlike a
      // Brownian/thermal jitter, which would nudge n.vx/n.vy and carry momentum frame to frame),
      // and applied only at render time — the particle's actual n.x/n.y stay exact. Meant to read
      // as intrinsic positional uncertainty (a Heisenberg-style fuzzy cloud) rather than being
      // visibly "pushed around" by anything.
      const isTouchedNow = displayTouched(n);
      if (isTouchedNow) {
        sx += (Math.random() - 0.5) * POSITION_UNCERTAINTY_PX;
        sy += (Math.random() - 0.5) * POSITION_UNCERTAINTY_PX;
      }
      const r = Math.max(n.radius * view.scale, 1.4) * presence;
      if (sx < -50 || sy < -50 || sx > cssW + 50 || sy > cssH + 50) continue;

      const rgb = intensityRGB(n.color, n.intensity);
      const rgbStr = rgb.join(',');
      // Breathing/twinkle: no random baseline any more — a clean file just sits still (twinkle=1);
      // only a file with uncommitted local changes right now pulses, distinct from the wave rings
      // above, which reflect the last COMMIT instead of the live working tree. Speed scales with
      // dirtyChangeRatio (how much of the file's own content is currently changed, live) — a
      // one-line tweak breathes slowly, a near-total rewrite breathes noticeably faster.
      const DIRTY_BREATH_MIN = 1;
      const DIRTY_BREATH_MAX = 5;
      const twinkle = n.dirty
        ? 0.85 + 0.15 * Math.sin(t * (DIRTY_BREATH_MIN + n.dirtyChangeRatio * (DIRTY_BREATH_MAX - DIRTY_BREATH_MIN)) + n.phase)
        : 1;
      if (!dense) {
        // Wave: a persistent "still part of the latest commit" indicator, shown only on touched
        // particles. Visibility per ring is fixed (each ring still fades as it expands outward,
        // same as before) — what n.changeRatio actually drives is how many concentric rings are
        // in flight at once (1 for a tiny tweak, up to WAVE_MAX_RINGS for a near-total rewrite),
        // so "how big was this change" reads as density rather than brightness.
        const displayRatio = displayChangeRatio(n);
        const ringCount = displayRatio > 0
          ? Math.min(WAVE_MAX_RINGS, Math.max(1, Math.round(1 + displayRatio * (WAVE_MAX_RINGS - 1))))
          : 0;
        for (let i = 0; i < ringCount; i++) {
          const wave = ((t * 0.5 + n.phase / (Math.PI * 2) + i / ringCount) % 1);
          const waveR = r + wave * r * 3.2;
          const waveAlpha = (1 - wave) * 0.35;
          if (waveAlpha <= 0.005) continue;
          ctx.beginPath();
          ctx.arc(sx, sy, waveR, 0, Math.PI * 2);
          ctx.strokeStyle = `rgba(${rgbStr},${waveAlpha.toFixed(3)})`;
          ctx.lineWidth = 1;
          ctx.stroke();
        }

        // Halo: radial gradient, the brighter the particle the bigger its glow
        const haloR = r * (3 + n.intensity * 2.5);
        const grad = ctx.createRadialGradient(sx, sy, 0, sx, sy, haloR);
        grad.addColorStop(0, `rgba(${rgbStr},${(0.55 * twinkle).toFixed(3)})`);
        grad.addColorStop(0.4, `rgba(${rgbStr},${(0.18 * twinkle).toFixed(3)})`);
        grad.addColorStop(1, `rgba(${rgbStr},0)`);
        ctx.beginPath();
        ctx.arc(sx, sy, haloR, 0, Math.PI * 2);
        ctx.fillStyle = grad;
        ctx.fill();
      }

      // Particle core: solid disc, or an "electron cloud" radial gradient (debug toggle to compare
      // look/perf) — the gradient fades a soft, fuzzy edge instead of a hard circle boundary. Capped
      // at the particle's own radius (not beyond) so it can never visually bleed onto a neighboring
      // particle, however close — same reasoning as dropping shadowBlur for the hover ring above.
      // createRadialGradient is a real per-frame cost (recomputed every particle, every frame,
      // unlike a cached sprite), so this is exactly the tradeoff worth eyeballing.
      const CLOUD_MODE = true;
      if (CLOUD_MODE) {
        const cloudR = r * twinkle;
        const cloudGrad = ctx.createRadialGradient(sx, sy, 0, sx, sy, cloudR);
        cloudGrad.addColorStop(0, coreColor(n.color, n.intensity));
        cloudGrad.addColorStop(0.45, `rgba(${rgbStr},0.6)`);
        cloudGrad.addColorStop(1, `rgba(${rgbStr},0)`);
        ctx.beginPath();
        ctx.arc(sx, sy, cloudR, 0, Math.PI * 2);
        ctx.fillStyle = cloudGrad;
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.arc(sx, sy, r * twinkle, 0, Math.PI * 2);
        ctx.fillStyle = coreColor(n.color, n.intensity);
        ctx.fill();
      }

      // Touched-state flip: a discrete event (see refreshTouchedFiles), so it flashes as an
      // expanding ring rather than blending in with the continuous twinkle/glow above
      if (n.flashUntil && t * 1000 < n.flashUntil) {
        const remain = (n.flashUntil - t * 1000) / TOUCH_FLASH_MS; // 1 -> 0
        ctx.beginPath();
        ctx.arc(sx, sy, r * (1 + (1 - remain) * 5), 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(255,255,255,${(remain * 0.8).toFixed(3)})`;
        ctx.lineWidth = 2;
        ctx.stroke();
      }

      // Hover/select highlight: a precise ring right at the particle's own edge — no shadowBlur,
      // no gradient. shadowBlur's "glow" used to bleed onto whatever particle happened to be
      // geometrically close by (regardless of any actual relationship to the hovered one), which
      // read as unrelated neighbors "lighting up together"; a tight stroke on the particle's own
      // path can't spill onto anyone else no matter how close two particles sit on screen.
      if (n.id === hoveredId && n.id !== selectedId) {
        ctx.beginPath();
        ctx.arc(sx, sy, r * twinkle + 2, 0, Math.PI * 2);
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = `rgba(${rgbStr},0.9)`;
        ctx.stroke();
      }
      if (n.id === selectedId) {
        ctx.beginPath();
        ctx.arc(sx, sy, r * twinkle + 2, 0, Math.PI * 2);
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();
      }
    }
    ctx.shadowBlur = 0;

    // Target lock reticles: only for hovered/selected particles (at most two nodes per frame)
    if (hoveredId || selectedId) {
      for (const n of nodes) {
        if (n.id !== hoveredId && n.id !== selectedId) continue;
        if (nodePresence(n, t * 1000) <= 0) continue;
        if (isHistoryHidden(n)) continue;
        drawTargetReticle(n, t, n.id === selectedId);
      }
    }

    // Hand skeleton: overlay the detected hands directly onto the starmap, hovering over the canvas like AR
    if (handLandmarks.length && window.CosmosHands) {
      const connections = window.CosmosHands.HAND_CONNECTIONS || [];
      for (const landmarks of handLandmarks) {
        ctx.strokeStyle = 'rgba(109,240,255,0.45)';
        ctx.lineWidth = 1.5;
        ctx.shadowBlur = 8;
        ctx.shadowColor = 'rgba(109,240,255,0.6)';
        for (const [a, b] of connections) {
          const pa = landmarks[a];
          const pb = landmarks[b];
          ctx.beginPath();
          ctx.moveTo(pa.x * cssW, pa.y * cssH);
          ctx.lineTo(pb.x * cssW, pb.y * cssH);
          ctx.stroke();
        }
        ctx.shadowBlur = 0;
        ctx.fillStyle = 'rgba(180,230,255,0.85)';
        for (const p of landmarks) {
          ctx.beginPath();
          ctx.arc(p.x * cssW, p.y * cssH, 2.5, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    // Hand cursor: map the camera-detected hand straight onto the canvas, giving visual feedback on where it's pointing
    if (handCursor) {
      const hx = handCursor.x * cssW;
      const hy = handCursor.y * cssH;
      ctx.strokeStyle = 'rgba(109,240,255,0.85)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(hx, hy, 14, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(hx - 20, hy);
      ctx.lineTo(hx - 8, hy);
      ctx.moveTo(hx + 8, hy);
      ctx.lineTo(hx + 20, hy);
      ctx.moveTo(hx, hy - 20);
      ctx.lineTo(hx, hy - 8);
      ctx.moveTo(hx, hy + 8);
      ctx.lineTo(hx, hy + 20);
      ctx.stroke();
    }

    drawRulers();
    drawCompassDial();
    drawTimeArc();
    updateTelemetry();
  }

  function drawTargetReticle(n, t, isSelected) {
    const [sx, sy] = worldToScreen(n.x, n.y);
    const r = Math.max(n.radius * view.scale, 1.4) * nodePresence(n, t * 1000);
    if (sx < -60 || sy < -60 || sx > cssW + 60 || sy > cssH + 60) return;

    const accent = isSelected ? '255, 179, 71' : '109, 240, 255';
    const reticleR = Math.max(r + 10, 16);
    const rot = t * (isSelected ? -0.55 : 0.7);

    // Rotating 4-segment orbital lock ring
    ctx.save();
    ctx.translate(sx, sy);
    ctx.rotate(rot);
    ctx.strokeStyle = `rgba(${accent}, ${isSelected ? 0.9 : 0.72})`;
    ctx.lineWidth = isSelected ? 1.5 : 1.1;
    for (let i = 0; i < 4; i++) {
      const a0 = i * (Math.PI / 2) + 0.18;
      const a1 = (i + 1) * (Math.PI / 2) - 0.18;
      ctx.beginPath();
      ctx.arc(0, 0, reticleR, a0, a1);
      ctx.stroke();
    }
    ctx.restore();

    // 4 cardinal inward lock ticks
    ctx.strokeStyle = `rgba(${accent}, 0.85)`;
    ctx.lineWidth = 1;
    const tickIn = reticleR - 3;
    const tickOut = reticleR + 4;
    ctx.beginPath();
    ctx.moveTo(sx - tickOut, sy); ctx.lineTo(sx - tickIn, sy);
    ctx.moveTo(sx + tickIn, sy); ctx.lineTo(sx + tickOut, sy);
    ctx.moveTo(sx, sy - tickOut); ctx.lineTo(sx, sy - tickIn);
    ctx.moveTo(sx, sy + tickIn); ctx.lineTo(sx, sy + tickOut);
    ctx.stroke();

    // Angled callout leader line + compact tactical HUD tag
    const dirX = sx > cssW * 0.68 ? -1 : 1;
    const dirY = sy < 90 ? 1 : -1;
    const elbowX = sx + dirX * (reticleR + 12);
    const elbowY = sy + dirY * 14;

    const isModified = displayTouched(n) || n.dirty;
    const tagSuffix = isSelected ? ' [LOCK]' : (isModified ? ' [MOD]' : '');
    const titleLine = n.label + tagSuffix;
    const shortPath = n.id.length > 34 ? '…' + n.id.slice(-33) : n.id;
    const subLine = `${(n.size / 1024).toFixed(1)} KB · DEG ${n.degree} · ${shortPath}`;

    ctx.font = '11px "Share Tech Mono", monospace';
    const w1 = ctx.measureText(titleLine).width;
    ctx.font = '9.5px "Share Tech Mono", monospace';
    const w2 = ctx.measureText(subLine).width;
    const boxW = Math.max(w1, w2) + 16;
    const boxH = 30;
    const lineEndX = elbowX + dirX * boxW;

    ctx.beginPath();
    ctx.moveTo(sx + dirX * (reticleR * 0.72), sy + dirY * (reticleR * 0.72));
    ctx.lineTo(elbowX, elbowY);
    ctx.lineTo(lineEndX, elbowY);
    ctx.strokeStyle = `rgba(${accent}, 0.65)`;
    ctx.lineWidth = 1;
    ctx.stroke();

    const boxX = dirX > 0 ? elbowX : elbowX - boxW;
    const boxY = dirY < 0 ? elbowY - boxH : elbowY;
    ctx.fillStyle = 'rgba(5, 11, 20, 0.78)';
    ctx.fillRect(boxX, boxY, boxW, boxH);
    ctx.strokeStyle = `rgba(${accent}, 0.38)`;
    ctx.strokeRect(boxX, boxY, boxW, boxH);

    ctx.textAlign = 'left';
    ctx.font = '11px "Share Tech Mono", monospace';
    ctx.fillStyle = isSelected || isModified ? 'rgba(255, 198, 110, 0.96)' : 'rgba(214, 245, 255, 0.96)';
    ctx.fillText(titleLine, boxX + 8, boxY + 12);

    ctx.font = '9.5px "Share Tech Mono", monospace';
    ctx.fillStyle = 'rgba(130, 190, 205, 0.85)';
    ctx.fillText(subLine, boxX + 8, boxY + 24);
  }

  function updateTelemetry() {
    if (!teleZoomEl) return;
    const now = performance.now();
    if (now - lastTelemetryAt < 60) return;
    lastTelemetryAt = now;

    const isHistory = historySelected >= 0;
    if (teleModeEl) {
      teleModeEl.textContent = isHistory ? 'HISTORY' : 'LIVE';
      teleModeEl.classList.toggle('amber', isHistory);
    }
    if (teleDotEl) {
      teleDotEl.classList.toggle('amber', isHistory || draggingTime || Boolean(selectedId));
    }
    if (teleCamEl) {
      teleCamEl.textContent = `${Math.round(view.x)} / ${Math.round(view.y)}`;
    }
    if (telePtrEl) {
      if (pointerScreen) {
        const [wx, wy] = screenToWorld(pointerScreen[0], pointerScreen[1]);
        telePtrEl.textContent = `${Math.round(wx)} / ${Math.round(wy)}`;
      } else {
        telePtrEl.textContent = '-- / --';
      }
    }
    teleZoomEl.textContent = `${Math.round(view.scale * 100)}%`;
    if (teleHdgEl) {
      const deg = Math.round(((-view.rotation * 180) / Math.PI + 360) % 360);
      teleHdgEl.textContent = `${String(deg).padStart(3, '0')}°`;
    }
    if (teleLockEl) {
      const targetId = selectedId || hoveredId;
      const target = targetId ? nodeById.get(targetId) : null;
      teleLockEl.textContent = target ? target.label : 'NONE';
      teleLockEl.classList.toggle('locked', Boolean(selectedId));
    }
  }

  // ---- Reference rulers: fixed in screen space, follow pan/zoom, unaffected by rotation (measures "distance from screen center") ----
  function niceStep(target) {
    const magnitude = Math.pow(10, Math.floor(Math.log10(Math.max(target, 1e-6))));
    const residual = target / magnitude;
    let niceResidual;
    if (residual > 5) niceResidual = 10;
    else if (residual > 2) niceResidual = 5;
    else if (residual > 1) niceResidual = 2;
    else niceResidual = 1;
    return niceResidual * magnitude;
  }

  function drawRulers() {
    const step = niceStep(60 / view.scale);
    const pxStep = step * view.scale;
    if (!(pxStep > 0) || !isFinite(pxStep)) return;

    ctx.strokeStyle = 'rgba(109,240,255,0.12)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, 0.5); ctx.lineTo(cssW, 0.5);
    ctx.moveTo(0.5, 0); ctx.lineTo(0.5, cssH);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(109,240,255,0.24)';
    ctx.fillStyle = 'rgba(143,184,194,0.75)';
    ctx.font = '9px "Share Tech Mono", monospace';

    const centerX = cssW / 2;
    for (let k = Math.ceil(-centerX / pxStep); centerX + k * pxStep <= cssW; k++) {
      const x = centerX + k * pxStep;
      if (x >= 0) {
        const tickH = k === 0 ? 15 : 8;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, tickH);
        ctx.stroke();
        if (k === 0) {
          ctx.fillStyle = 'rgba(109,240,255,0.85)';
          ctx.beginPath();
          ctx.moveTo(x, tickH + 4);
          ctx.lineTo(x - 3, tickH);
          ctx.lineTo(x + 3, tickH);
          ctx.closePath();
          ctx.fill();
          ctx.fillStyle = 'rgba(143,184,194,0.75)';
        } else {
          ctx.fillText(String(Math.round(k * step)), x + 3, tickH + 7);
        }
      }
      const subX = x + pxStep * 0.5;
      if (subX >= 0 && subX <= cssW) {
        ctx.beginPath();
        ctx.moveTo(subX, 0);
        ctx.lineTo(subX, 4);
        ctx.stroke();
      }
    }

    const centerY = cssH / 2;
    for (let k = Math.ceil(-centerY / pxStep); centerY + k * pxStep <= cssH; k++) {
      const y = centerY + k * pxStep;
      if (y >= 0) {
        const tickW = k === 0 ? 15 : 8;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(tickW, y);
        ctx.stroke();
        if (k === 0) {
          ctx.fillStyle = 'rgba(109,240,255,0.85)';
          ctx.beginPath();
          ctx.moveTo(tickW + 4, y);
          ctx.lineTo(tickW, y - 3);
          ctx.lineTo(tickW, y + 3);
          ctx.closePath();
          ctx.fill();
          ctx.fillStyle = 'rgba(143,184,194,0.75)';
        } else {
          ctx.fillText(String(Math.round(k * step)), tickW + 3, y - 2);
        }
      }
      const subY = y + pxStep * 0.5;
      if (subY >= 0 && subY <= cssH) {
        ctx.beginPath();
        ctx.moveTo(0, subY);
        ctx.lineTo(4, subY);
        ctx.stroke();
      }
    }
  }

  // ---- Circular compass: the outer ring counter-rotates to show the current view heading; the
  // center shows zoom%/rotation angle; click to reset rotation ----
  function compassCenter() {
    return [cssW / 2, cssH - 58];
  }
  const COMPASS_RADIUS = 34;
  function isInCompassDial(sx, sy) {
    const [cx, cy] = compassCenter();
    return Math.hypot(sx - cx, sy - cy) <= COMPASS_RADIUS;
  }

  function drawCompassDial() {
    const [cx, cy] = compassCenter();
    const R = COMPASS_RADIUS;

    // Outer orbital dashed guide ring
    ctx.save();
    ctx.setLineDash([3, 5]);
    ctx.beginPath();
    ctx.arc(cx, cy, R + 6, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(109,240,255,0.2)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(-view.rotation);
    ctx.lineWidth = 1;
    for (let deg = 0; deg < 360; deg += 10) {
      const a = (deg * Math.PI) / 180;
      const isMajor = deg % 90 === 0;
      const isMid = deg % 30 === 0;
      const inner = isMajor ? R - 9 : (isMid ? R - 6 : R - 3);
      ctx.strokeStyle = isMajor ? 'rgba(109,240,255,0.72)' : (isMid ? 'rgba(109,240,255,0.42)' : 'rgba(109,240,255,0.18)');
      ctx.beginPath();
      ctx.moveTo(Math.sin(a) * inner, -Math.cos(a) * inner);
      ctx.lineTo(Math.sin(a) * R, -Math.cos(a) * R);
      ctx.stroke();
    }
    ctx.font = '8.5px "Share Tech Mono", monospace';
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(255,179,71,0.95)';
    ctx.fillText('N', 0, -R + 14);
    ctx.fillStyle = 'rgba(109,240,255,0.45)';
    ctx.fillText('E', R - 13, 3);
    ctx.fillText('S', 0, R - 10);
    ctx.fillText('W', -R + 13, 3);
    ctx.restore();

    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(109,240,255,0.3)';
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx, cy, R - 12, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(109,240,255,0.14)';
    ctx.stroke();

    // A fixed small triangle at the top: the reference point for the current screen orientation
    ctx.beginPath();
    ctx.moveTo(cx, cy - R - 8);
    ctx.lineTo(cx - 4, cy - R + 2);
    ctx.lineTo(cx + 4, cy - R + 2);
    ctx.closePath();
    ctx.fillStyle = 'rgba(109,240,255,0.95)';
    ctx.fill();

    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(214,245,255,0.95)';
    ctx.font = '10px "Share Tech Mono", monospace';
    ctx.fillText(Math.round(view.scale * 100) + '%', cx, cy - 1);
    ctx.fillStyle = 'rgba(143,184,194,0.88)';
    ctx.font = '8.5px "Share Tech Mono", monospace';
    const deg = Math.round(((-view.rotation * 180) / Math.PI + 360) % 360);
    ctx.fillText('HDG ' + String(deg).padStart(3, '0') + '°', cx, cy + 10);
    ctx.textAlign = 'left';
  }

  // ---- Time dial: a compact, self-contained arch near the bottom edge (distinct from the small
  // compass ring above it — tick marks + a grabbable handle instead of a heading needle). Fixed
  // on-screen width and a ~140° span (not a full semicircle) so it reads as a discrete widget
  // rather than a thin line running the width of the screen; oldest loaded commit is the left
  // leg, "now" is the right leg. ----
  const ARCH_WIDTH = 340; // on-screen distance between the two legs of the arch
  const ARCH_SPAN = (140 * Math.PI) / 180; // total angular sweep
  const ARCH_BASE_MARGIN = 22; // gap between the arch's legs and the screen's bottom edge
  const ARCH_MIN_THETA = -Math.PI / 2 - ARCH_SPAN / 2; // left leg
  const ARCH_MAX_THETA = -Math.PI / 2 + ARCH_SPAN / 2; // right leg ("now")
  const TIME_ARC_BAND = 22; // how close to the arch counts as a hit, for dragging — generous, plus the handle has its own larger hit radius
  const TIME_HANDLE_HIT_R = 22;
  function timeArcRadius() {
    // half-width = R * sin(ARCH_SPAN/2) (the horizontal offset of each leg from the arch's apex)
    return Math.min(ARCH_WIDTH / (2 * Math.sin(ARCH_SPAN / 2)), cssW * 0.42);
  }
  function timeArcCenter() {
    const R = timeArcRadius();
    // Solve cy so the legs (at ARCH_MIN/MAX_THETA) land exactly ARCH_BASE_MARGIN above the bottom edge
    const legY = R * Math.sin(ARCH_MIN_THETA);
    return [cssW / 2, cssH - ARCH_BASE_MARGIN - legY];
  }
  function timeHandlePoint(theta) {
    const [cx, cy] = timeArcCenter();
    const R = timeArcRadius();
    return [cx + Math.cos(theta) * R, cy + Math.sin(theta) * R];
  }
  function currentTimeTheta() {
    return historySelected === -1 ? ARCH_MAX_THETA : angleForTime(historyWindow[historySelected].time);
  }
  function isInTimeArc(sx, sy) {
    const [cx, cy] = timeArcCenter();
    const [hx, hy] = timeHandlePoint(currentTimeTheta());
    if (Math.hypot(sx - hx, sy - hy) <= TIME_HANDLE_HIT_R) return true; // grab the handle directly
    const theta = Math.atan2(sy - cy, sx - cx);
    if (theta < ARCH_MIN_THETA - 0.05 || theta > ARCH_MAX_THETA + 0.05) return false;
    const d = Math.hypot(sx - cx, sy - cy);
    return Math.abs(d - timeArcRadius()) <= TIME_ARC_BAND;
  }
  function timeAngleFor(sx, sy) {
    const [cx, cy] = timeArcCenter();
    const a = Math.atan2(sy - cy, sx - cx);
    return Math.min(ARCH_MAX_THETA, Math.max(ARCH_MIN_THETA, a));
  }
  function timeForAngle(angle) {
    if (historyWindow.length < 2) return historyWindow.length ? historyWindow[0].time : Date.now();
    const oldest = historyWindow[historyWindow.length - 1].time;
    const newest = historyWindow[0].time;
    const t = (angle - ARCH_MIN_THETA) / ARCH_SPAN; // 0 at left (oldest) .. 1 at right (newest)
    return oldest + t * (newest - oldest);
  }
  function angleForTime(time) {
    if (historyWindow.length < 2) return ARCH_MAX_THETA;
    const oldest = historyWindow[historyWindow.length - 1].time;
    const newest = historyWindow[0].time;
    if (newest === oldest) return ARCH_MAX_THETA;
    const t = (time - oldest) / (newest - oldest);
    return ARCH_MIN_THETA + Math.min(1, Math.max(0, t)) * ARCH_SPAN;
  }

  function drawTimeArc() {
    if (!gitRepo) return;
    const [cx, cy] = timeArcCenter();
    const R = timeArcRadius();
    const isHistory = historySelected >= 0;
    const arcAccent = isHistory ? '255,179,71' : '109,240,255';

    // Outer faint guide rail
    ctx.beginPath();
    ctx.arc(cx, cy, R + 5, ARCH_MIN_THETA, ARCH_MAX_THETA);
    ctx.strokeStyle = `rgba(${arcAccent},0.16)`;
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx, cy, R, ARCH_MIN_THETA, ARCH_MAX_THETA);
    ctx.strokeStyle = isHistory ? 'rgba(255,179,71,0.45)' : 'rgba(214,245,255,0.24)';
    ctx.lineWidth = 2;
    ctx.stroke();

    // Endpoint caps
    for (const endTheta of [ARCH_MIN_THETA, ARCH_MAX_THETA]) {
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(endTheta) * (R - 5), cy + Math.sin(endTheta) * (R - 5));
      ctx.lineTo(cx + Math.cos(endTheta) * (R + 6), cy + Math.sin(endTheta) * (R + 6));
      ctx.strokeStyle = `rgba(${arcAccent},0.5)`;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // Tick marks: one per loaded commit, distinct from the compass's heading-needle look
    for (let i = 0; i < historyWindow.length; i++) {
      const a = angleForTime(historyWindow[i].time);
      const isSel = i === historySelected;
      const inner = R - (isSel ? 11 : 6);
      const outer = R + (isSel ? 5 : 0);
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * inner, cy + Math.sin(a) * inner);
      ctx.lineTo(cx + Math.cos(a) * outer, cy + Math.sin(a) * outer);
      ctx.strokeStyle = isSel ? 'rgba(255,179,71,0.98)' : 'rgba(109,240,255,0.42)';
      ctx.lineWidth = isSel ? 2 : 1;
      ctx.stroke();
    }

    // Grabbable handle: sits on the arch at the current selection ("now" when live)
    const [hx, hy] = timeHandlePoint(currentTimeTheta());
    const handleR = draggingTime ? 9 : 7;
    ctx.beginPath();
    ctx.arc(hx, hy, handleR + 5, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(${arcAccent},0.18)`;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(hx, hy, handleR, 0, Math.PI * 2);
    ctx.fillStyle = isHistory ? 'rgba(255,179,71,0.95)' : 'rgba(255,255,255,0.95)';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = isHistory ? 'rgba(255,224,170,0.95)' : 'rgba(109,240,255,0.9)';
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.font = '9.5px "Share Tech Mono", monospace';
    if (historySelected >= 0 && historyWindow[historySelected]) {
      const c = historyWindow[historySelected];
      ctx.fillStyle = 'rgba(255,179,71,0.95)';
      ctx.fillText('HIST // ' + c.sha.slice(0, 7) + ' · ' + new Date(c.time).toLocaleDateString(), cx, cy - R - 10);
    } else if (draggingTime && historyLoading) {
      ctx.fillStyle = 'rgba(143,184,194,0.85)';
      ctx.fillText('LOADING HISTORY…', cx, cy - R - 10);
    } else {
      ctx.fillStyle = 'rgba(143,184,194,0.65)';
      ctx.fillText('TIMELINE ARC // DRAG TO TIME-TRAVEL', cx, cy - R - 10);
    }
    ctx.textAlign = 'left';
  }

  async function loadHistoryWindow(beforeIso) {
    if (historyLoading) return;
    historyLoading = true;
    try {
      let url = '/api/history?limit=80';
      if (beforeIso) url += '&before=' + encodeURIComponent(beforeIso);
      const res = await fetch(url);
      const data = await res.json();
      historyWindow = beforeIso ? historyWindow.concat(data.commits) : data.commits;
      historyHasMore = data.hasMore;
    } catch {
      // leave whatever window we already had
    } finally {
      historyLoading = false;
    }
  }

  // Fetches which files existed as of `sha` (debounced — a fast drag can flip through many
  // commits per second, and each check is a full `git ls-tree -r`) so particles for files not
  // yet created at that point in history can be hidden instead of misleadingly still showing.
  function scheduleHistoryExistFetch(sha) {
    if (historyExistFetchTimer) clearTimeout(historyExistFetchTimer);
    historyExistFetchTimer = setTimeout(async () => {
      historyExistFetchSha = sha;
      try {
        const res = await fetch('/api/tree?sha=' + encodeURIComponent(sha));
        const data = await res.json();
        if (historyExistFetchSha !== sha) return; // superseded by a newer selection meanwhile
        historyExistingFiles = new Set(data.files);
      } catch {
        // leave whatever set we already had
      }
    }, 120);
  }

  // Selecting a commit only overrides how touched/changeRatio/existence are *displayed* (see
  // displayTouched / displayChangeRatio in draw()) — it never rewrites n.touched/n.changeRatio,
  // which stay the live values refreshTouchedFiles maintains, so returning to "now" needs no
  // re-fetch there (existence resets to "all visible" instantly too).
  function selectHistoryIndex(i) {
    if (i <= 0) {
      historySelected = -1;
      historyTouched = null;
      historyExistingFiles = null;
      historyExistFetchSha = null;
      if (historyExistFetchTimer) { clearTimeout(historyExistFetchTimer); historyExistFetchTimer = null; }
      return;
    }
    if (i === historySelected) return;
    historySelected = i;
    const commit = historyWindow[i];
    historyTouched = new Map(commit.files.map((f) => [f.rel, f.lines]));
    scheduleHistoryExistFetch(commit.sha);
  }

  function handleTimeDrag(sx, sy) {
    if (!historyWindow.length) return;
    const angle = timeAngleFor(sx, sy);
    // Reached the oldest loaded edge with more history available: page in an older window
    if (angle <= ARCH_MIN_THETA + 0.02 && historyHasMore && !historyLoading) {
      loadHistoryWindow(new Date(historyWindow[historyWindow.length - 1].time).toISOString());
    }
    const target = timeForAngle(angle);
    let best = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < historyWindow.length; i++) {
      const diff = Math.abs(historyWindow[i].time - target);
      if (diff < bestDiff) { bestDiff = diff; best = i; }
    }
    selectHistoryIndex(best);
  }

  function displayTouched(n) {
    return historyTouched ? historyTouched.has(n.id) : n.touched;
  }
  function displayChangeRatio(n) {
    if (!historyTouched) return n.changeRatio;
    const lines = historyTouched.get(n.id);
    if (lines === undefined) return 0;
    // No historical file-size snapshot on the client, so approximate against current size
    // instead of the real "fraction of this file's lines" changeRatio uses for the live commit
    return Math.min(1, lines / Math.max(20, n.size / 30));
  }

  // Not just hidden from rendering — excluded from grid/step/springs/ambient sound too, so
  // scrubbing back to an early, sparse commit actually cuts the O(n) physics and audio work down
  // to whatever existed then, instead of still simulating every current file in the background.
  function isHistoryHidden(n) {
    return !!(historyExistingFiles && !historyExistingFiles.has(n.id));
  }

  // Ambient sound field: every particle can sustain a tone, but only the batch nearest the
  // screen center gets picked (bounded voices), throttled to recompute every ~200ms instead
  // of sorting all particles every frame
  const AMBIENT_VOICES = 24;
  let ambientTickCounter = 0;
  function updateAmbientField() {
    if (!audioEnabled || !nodes.length) return;
    const maxListenR = Math.max(cssW, cssH) * 0.55;
    const near = [];
    for (const n of nodes) {
      if (isHistoryHidden(n)) continue;
      const [sx, sy] = worldToScreen(n.x, n.y);
      const dx = sx - cssW / 2;
      const dy = sy - cssH / 2;
      const dist = Math.hypot(dx, dy);
      if (dist > maxListenR) continue;
      near.push({ n, dx, dist });
    }
    near.sort((a, b) => a.dist - b.dist);
    const candidates = near.slice(0, AMBIENT_VOICES).map(({ n, dx, dist }) => {
      const proximity = 1 - dist / maxListenR;
      return {
        id: n.id,
        ext: n.ext,
        label: n.label,
        radius: n.radius,
        intensity: n.intensity,
        gain: proximity * proximity * 0.12,
        pan: Math.max(-1, Math.min(1, dx / (cssW / 2))),
      };
    });
    window.CosmosAudio && window.CosmosAudio.updateAmbient(candidates);
  }

  function loop() {
    step();
    draw();
    ambientTickCounter++;
    if (ambientTickCounter % 12 === 0) updateAmbientField();
    requestAnimationFrame(loop);
  }

  // ---- Interaction: drag to pan / zoom / drag a particle / click to select ----
  let dragging = false;
  let dragNode = null;
  let dragMoved = false;
  let lastMouse = [0, 0];

  function pickNode(sx, sy) {
    const [wx, wy] = screenToWorld(sx, sy);
    let best = null;
    let bestDist = Infinity;
    for (const n of nodes) {
      if (isHistoryHidden(n)) continue;
      const dx = n.x - wx;
      const dy = n.y - wy;
      const d = Math.sqrt(dx * dx + dy * dy);
      const hitR = Math.max(n.radius, 6);
      if (d <= hitR && d < bestDist) {
        best = n;
        bestDist = d;
      }
    }
    return best;
  }

  canvas.addEventListener('mousedown', (e) => {
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    if (isInCompassDial(sx, sy)) {
      view.rotation = 0;
      return;
    }
    if (isInTimeArc(sx, sy)) {
      draggingTime = true;
      if (!historyWindow.length) loadHistoryWindow();
      else handleTimeDrag(sx, sy);
      return;
    }
    const hit = pickNode(sx, sy);
    dragMoved = false;
    if (hit) {
      dragNode = hit;
      hit.fixed = true;
    } else {
      dragging = true;
      canvas.classList.add('dragging');
    }
    lastMouse = [e.clientX, e.clientY];
  });

  window.addEventListener('mousemove', (e) => {
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    pointerScreen = [sx, sy];

    const ddx = e.clientX - lastMouse[0];
    const ddy = e.clientY - lastMouse[1];
    if (Math.abs(ddx) > 2 || Math.abs(ddy) > 2) dragMoved = true;

    if (draggingTime) {
      handleTimeDrag(sx, sy);
    } else if (dragNode) {
      const [wx, wy] = screenToWorld(sx, sy);
      dragNode.x = wx;
      dragNode.y = wy;
      dragNode.vx = 0;
      dragNode.vy = 0;
    } else if (dragging && e.shiftKey) {
      // Shift+drag = rotate the view around the point under the mouse (that world point stays under the cursor)
      const [wx, wy] = screenToWorld(sx, sy);
      view.rotation += ddx * 0.006;
      const [nwx, nwy] = screenToWorld(sx, sy);
      view.x += wx - nwx;
      view.y += wy - nwy;
    } else if (dragging) {
      const [worldDx, worldDy] = screenDeltaToWorld(ddx, ddy);
      view.x -= worldDx;
      view.y -= worldDy;
    } else {
      const hit = pickNode(sx, sy);
      hoveredId = hit ? hit.id : null;
      if (hoveredId && hoveredId !== lastHoveredId && audioEnabled) {
        window.CosmosAudio && window.CosmosAudio.uiHover && window.CosmosAudio.uiHover();
      }
      lastHoveredId = hoveredId;
      canvas.style.cursor = hit ? 'pointer' : 'grab';
    }
    lastMouse = [e.clientX, e.clientY];
  });

  canvas.addEventListener('mouseleave', () => {
    pointerScreen = null;
    hoveredId = null;
    lastHoveredId = null;
  });

  window.addEventListener('mouseup', (e) => {
    if (draggingTime) {
      draggingTime = false;
      return;
    }
    if (dragNode && !dragMoved) {
      highlightNode(dragNode);
    } else if (!dragNode && !dragging) {
      // no-op
    } else if (dragging && !dragMoved) {
      const rect = canvas.getBoundingClientRect();
      const hit = pickNode(e.clientX - rect.left, e.clientY - rect.top);
      if (hit) highlightNode(hit);
    }
    dragNode = null;
    dragging = false;
    canvas.classList.remove('dragging');
  });

  canvas.addEventListener('dblclick', (e) => {
    const rect = canvas.getBoundingClientRect();
    const hit = pickNode(e.clientX - rect.left, e.clientY - rect.top);
    if (hit) openNodeDetail(hit);
  });

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const [wx, wy] = screenToWorld(sx, sy);
    const factor = Math.exp(-e.deltaY * 0.001);
    view.scale = Math.min(20, Math.max(0.05, view.scale * factor));
    const [nwx, nwy] = screenToWorld(sx, sy);
    view.x += wx - nwx;
    view.y += wy - nwy;
  }, { passive: false });

  // ---- Touch: one finger drag to pan/move a particle/select, two fingers to pinch-zoom ----
  let pinch = null;

  function touchScreenPoint(t) {
    const rect = canvas.getBoundingClientRect();
    return [t.clientX - rect.left, t.clientY - rect.top];
  }

  canvas.addEventListener('touchstart', (e) => {
    e.preventDefault();
    if (e.touches.length === 1) {
      const t = e.touches[0];
      const [sx, sy] = touchScreenPoint(t);
      if (isInCompassDial(sx, sy)) {
        view.rotation = 0;
        return;
      }
      if (isInTimeArc(sx, sy)) {
        draggingTime = true;
        if (!historyWindow.length) loadHistoryWindow();
        else handleTimeDrag(sx, sy);
        return;
      }
      const hit = pickNode(sx, sy);
      dragMoved = false;
      if (hit) {
        dragNode = hit;
        hit.fixed = true;
      } else {
        dragging = true;
        canvas.classList.add('dragging');
      }
      lastMouse = [t.clientX, t.clientY];
    } else if (e.touches.length >= 2) {
      dragNode = null;
      dragging = false;
      const [x1, y1] = touchScreenPoint(e.touches[0]);
      const [x2, y2] = touchScreenPoint(e.touches[1]);
      pinch = {
        startDist: Math.hypot(x2 - x1, y2 - y1) || 1,
        startAngle: Math.atan2(y2 - y1, x2 - x1),
        startScale: view.scale,
        startRotation: view.rotation,
        anchorWorld: screenToWorld((x1 + x2) / 2, (y1 + y2) / 2),
      };
    }
  }, { passive: false });

  canvas.addEventListener('touchmove', (e) => {
    e.preventDefault();
    if (draggingTime && e.touches.length === 1) {
      const [sx, sy] = touchScreenPoint(e.touches[0]);
      handleTimeDrag(sx, sy);
    } else if (e.touches.length === 1 && !pinch) {
      const t = e.touches[0];
      const ddx = t.clientX - lastMouse[0];
      const ddy = t.clientY - lastMouse[1];
      if (Math.abs(ddx) > 2 || Math.abs(ddy) > 2) dragMoved = true;

      if (dragNode) {
        const [wx, wy] = screenToWorld(...touchScreenPoint(t));
        dragNode.x = wx;
        dragNode.y = wy;
        dragNode.vx = 0;
        dragNode.vy = 0;
      } else if (dragging) {
        const [worldDx, worldDy] = screenDeltaToWorld(ddx, ddy);
        view.x -= worldDx;
        view.y -= worldDy;
      }
      lastMouse = [t.clientX, t.clientY];
    } else if (e.touches.length >= 2 && pinch) {
      // Standard two-finger gesture: midpoint movement = pan, distance change = zoom,
      // angle change of the line between them = rotate — all three apply at once
      const [x1, y1] = touchScreenPoint(e.touches[0]);
      const [x2, y2] = touchScreenPoint(e.touches[1]);
      const midX = (x1 + x2) / 2;
      const midY = (y1 + y2) / 2;
      const dist = Math.hypot(x2 - x1, y2 - y1) || 1;
      const angle = Math.atan2(y2 - y1, x2 - x1);
      view.scale = Math.min(20, Math.max(0.05, pinch.startScale * (dist / pinch.startDist)));
      view.rotation = pinch.startRotation + (angle - pinch.startAngle);
      const [ax, ay] = pinch.anchorWorld;
      [view.x, view.y] = solveViewOffsetForAnchor(ax, ay, midX, midY);
    }
  }, { passive: false });

  canvas.addEventListener('touchend', (e) => {
    if (e.touches.length === 0) {
      if (draggingTime) {
        draggingTime = false;
        return;
      }
      if (dragNode && !dragMoved) {
        openNodeDetail(dragNode);
      } else if (dragging && !dragMoved) {
        const rect = canvas.getBoundingClientRect();
        const hit = pickNode(lastMouse[0] - rect.left, lastMouse[1] - rect.top);
        if (hit) openNodeDetail(hit);
      }
      dragNode = null;
      dragging = false;
      pinch = null;
      canvas.classList.remove('dragging');
    } else if (e.touches.length === 1) {
      // Went from two fingers to one: reset the baseline to avoid a position jump
      pinch = null;
      lastMouse = [e.touches[0].clientX, e.touches[0].clientY];
    }
  }, { passive: false });

  // ---- Detail panel / diff ----
  function escapeHtml(s) {
    return s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  }

  function renderDiff(text) {
    if (!text) return '<p class="sub">No uncommitted changes</p>';
    return '<pre>' + text.split('\n').map((line) => {
      const esc = escapeHtml(line);
      if (line.startsWith('+') && !line.startsWith('+++')) return `<span class="diff-add">${esc}</span>`;
      if (line.startsWith('-') && !line.startsWith('---')) return `<span class="diff-del">${esc}</span>`;
      if (line.startsWith('@@')) return `<span class="diff-hunk">${esc}</span>`;
      return esc;
    }).join('\n') + '</pre>';
  }

  // A single click just highlights (selectedId drives the label + emphasis glow, no fetch) —
  // opening the panel needs a double-click, mirroring the hand-gesture design's single-pinch
  // (highlight) vs. double-pinch (open) split, for the same reason: a plain click/tap shouldn't
  // trigger a network fetch and a sliding panel just from pointing at something.
  function highlightNode(n) {
    selectedId = n.id;
    if (audioEnabled && window.CosmosAudio) {
      window.CosmosAudio.pluck(n);
      if (window.CosmosAudio.uiLock) window.CosmosAudio.uiLock();
    }
  }

  async function openNodeDetail(n) {
    selectedId = n.id;
    if (audioEnabled && window.CosmosAudio) {
      window.CosmosAudio.pluck(n);
      if (window.CosmosAudio.uiPanel) window.CosmosAudio.uiPanel(true);
    }
    panelTitle.textContent = n.label;
    panelMeta.textContent = `${n.id}  //  ${(n.size / 1024).toFixed(1)} KB  //  DEG ${n.degree}${gitRepo ? (n.touched ? '  //  STATUS: MODIFIED' : '  //  STATUS: NOMINAL') : ''}`;
    panelBody.innerHTML = '<p class="sub">Loading…</p>';
    panel.classList.add('open');
    document.body.classList.add('panel-open');

    if (!gitRepo) {
      const res = await fetch('/api/file?file=' + encodeURIComponent(n.id));
      const data = await res.json();
      panelBody.innerHTML = data.content
        ? '<h3>File preview</h3><pre>' + escapeHtml(data.content) + '</pre>'
        : '<p class="sub">Could not read this file (may be binary)</p>';
      return;
    }

    const res = await fetch('/api/diff?file=' + encodeURIComponent(n.id));
    const data = await res.json();
    let html = '';
    html += '<h3>Uncommitted changes</h3>' + renderDiff(data.diff);
    html += '<h3>Recent commits</h3><pre>' + escapeHtml(data.log || '(no history)') + '</pre>';
    panelBody.innerHTML = html;
  }

  document.getElementById('closePanel').addEventListener('click', () => {
    panel.classList.remove('open');
    document.body.classList.remove('panel-open');
    selectedId = null;
    if (audioEnabled && window.CosmosAudio && window.CosmosAudio.uiPanel) {
      window.CosmosAudio.uiPanel(false);
    }
  });

  searchEl.addEventListener('input', () => {
    const q = searchEl.value.trim().toLowerCase();
    if (!q) { selectedId = null; return; }
    const hit = nodes.find((n) => !isHistoryHidden(n) && n.id.toLowerCase().includes(q));
    if (hit) {
      selectedId = hit.id;
      view.x = hit.x;
      view.y = hit.y;
    }
  });

  // ---- Init: fetch data ----
  async function main() {
    const res = await fetch('/api/graph');
    const data = await res.json();
    nodes = data.nodes;
    edges = data.edges;
    gitRepo = data.gitRepo;
    nodeById = new Map(nodes.map((n) => [n.id, n]));
    edgeKeys = new Set(edges.map((e) => e.source + '=>' + e.target));
    rebuildChainSprings();

    rootLabel.textContent = `${nodes.length} particles · ${edges.length} strings${gitRepo ? ' · git connected' : ''}`;
    statsEl.textContent = `Max degree: ${data.maxDegree}`;

    const seen = new Map();
    for (const n of nodes) if (!seen.has(n.ext)) seen.set(n.ext, n.color);
    legendEl.innerHTML = [...seen.entries()]
      .sort()
      .map(([ext, color]) => `<span class="legend-item"><span class="dot" style="background:${color}"></span>${ext || '(no extension)'}</span>`)
      .join('');

    avgEntropy = recomputeAvgEntropy();

    initLayout();
    avgMass = recomputeAvgMass();
    loop();
    setInterval(refreshTouchedFiles, REFRESH_INTERVAL_MS);
  }

  main().catch((err) => {
    rootLabel.textContent = 'Failed to load: ' + err.message;
  });

  // ---- Music: off by default, only requests audio permission on click (browsers require a user gesture) ----
  soundToggleEl.addEventListener('click', async () => {
    if (!audioEnabled) {
      soundToggleEl.textContent = '…INITIALIZING AUDIO';
      try {
        await window.CosmosAudio.init();
        audioEnabled = true;
        window.CosmosAudio.setEnabled(true);
        window.CosmosAudio.updateEntropy(avgEntropy);
        soundToggleEl.textContent = '[●] AUDIO: ON';
        soundToggleEl.classList.add('on');
      } catch {
        soundToggleEl.textContent = '[○] AUDIO: UNAVAILABLE';
      }
    } else {
      audioEnabled = false;
      window.CosmosAudio.setEnabled(false);
      soundToggleEl.textContent = '[○] AUDIO: OFF';
      soundToggleEl.classList.remove('on');
    }
  });

  // ---- Gestures: camera-based two-hand tracking, mapped onto the canvas ----
  // one-hand fist = grab the canvas, then move = pan; open the fingers = release and stop;
  // both hands fisted = grab the canvas, spread/close = zoom, angle change of the line
  // between them = rotate, moving both hands = pan — all three apply at once; release
  // either hand = stop;
  // thumb-index pinch = select the nearest particle there.
  let twoHandGrabStart = null; // { dist, angle, scale, rotation }, the baseline state when the two-hand grab began
  let lastPinchId = null; // the particle id the last pinch hit, used to detect a "double pinch"
  let lastPinchTime = 0;
  const DOUBLE_PINCH_WINDOW = 450; // two pinches count as a double pinch if closer together than this (ms)
  handToggleEl.addEventListener('click', async () => {
    if (!handsEnabled) {
      handToggleEl.textContent = '…INITIALIZING OPTICS';
      try {
        await window.CosmosHands.start({
          overlayCanvas: handCanvasEl,
          onCursor: (x, y) => {
            handCursor = x === null ? null : { x, y };
          },
          onLandmarks: (hands) => {
            handLandmarks = hands;
          },
          onOneHandPan: (dxNorm, dyNorm) => {
            const pixelDx = dxNorm * cssW * 1.6;
            const pixelDy = dyNorm * cssH * 1.6;
            const [worldDx, worldDy] = screenDeltaToWorld(pixelDx, pixelDy);
            view.x -= worldDx;
            view.y -= worldDy;
          },
          onTwoHandTransform: (d, angle, midXNorm, midYNorm, phase) => {
            const sx = midXNorm * cssW;
            const sy = midYNorm * cssH;
            if (phase === 'start') {
              twoHandGrabStart = {
                dist: d, angle, scale: view.scale, rotation: view.rotation,
                anchorWorld: screenToWorld(sx, sy),
              };
              return;
            }
            if (!twoHandGrabStart) return;
            view.scale = Math.min(20, Math.max(0.05, twoHandGrabStart.scale * (d / twoHandGrabStart.dist)));
            view.rotation = twoHandGrabStart.rotation + (angle - twoHandGrabStart.angle);
            const [ax, ay] = twoHandGrabStart.anchorWorld;
            [view.x, view.y] = solveViewOffsetForAnchor(ax, ay, sx, sy);
          },
          onGrabState: (state) => {
            canvas.classList.toggle('dragging', state !== 'idle');
            if (state === 'idle') twoHandGrabStart = null;
          },
          onPinch: (xNorm, yNorm) => {
            // A single pinch is too easy to trigger by accident, so it only lightly highlights;
            // pinching the same particle again within the window (a double pinch) is what actually opens the detail panel
            const hit = pickNode(xNorm * cssW, yNorm * cssH);
            if (!hit) {
              lastPinchId = null;
              return;
            }
            const now = performance.now();
            const isDoublePinch = hit.id === lastPinchId && now - lastPinchTime < DOUBLE_PINCH_WINDOW;
            if (isDoublePinch) {
              openNodeDetail(hit);
              lastPinchId = null;
            } else {
              selectedId = hit.id;
              if (audioEnabled && window.CosmosAudio) {
                window.CosmosAudio.pluck(hit);
                if (window.CosmosAudio.uiLock) window.CosmosAudio.uiLock();
              }
              lastPinchId = hit.id;
              lastPinchTime = now;
            }
          },
        });
        handsEnabled = true;
        handPreviewEl.classList.add('show');
        handToggleEl.textContent = '[●] GESTURES: ON';
        handToggleEl.classList.add('on');
      } catch {
        handToggleEl.textContent = '[○] GESTURES: UNAVAILABLE';
      }
      // The camera permission dialog can drop the page out of fullscreen/landscape on mobile
      // browsers, whether or not permission was granted — re-apply it either way.
      await enterImmersiveMode();
    } else {
      window.CosmosHands.stop();
      handsEnabled = false;
      handCursor = null;
      handLandmarks = [];
      handPreviewEl.classList.remove('show');
      handToggleEl.textContent = '[○] GESTURES: OFF';
      handToggleEl.classList.remove('on');
    }
  });

  // ---- VR HUD feel: auto-fades out after a period of inactivity, brightens instantly on approach/interaction ----
  const hudEl = document.getElementById('hud');
  const hintEl = document.getElementById('hint');
  const helpToggleEl = document.getElementById('helpToggle');
  helpToggleEl.addEventListener('click', () => {
    hintEl.classList.toggle('show');
    helpToggleEl.classList.toggle('on', hintEl.classList.contains('show'));
  });
  let idleTimer = null;
  function wake() {
    hudEl.classList.remove('idle');
    document.body.classList.remove('hud-idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      hudEl.classList.add('idle');
      document.body.classList.add('hud-idle');
    }, 3200);
  }
  ['mousemove', 'mousedown', 'wheel', 'keydown'].forEach((evt) =>
    window.addEventListener(evt, wake, { passive: true })
  );
  wake();
})();
