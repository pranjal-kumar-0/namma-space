// First-person input for walk mode, done the way browser games do it: pointer-lock mouse look (drag-look when
// the lock is unavailable), WASD with acceleration and frame-rate independent damping, auto-run, a touch
// joystick, click / tap to pick a spot to walk to, plus eye-height easing, a gentle head bob and a sprint FOV kick.
// Movement and look only; collision and auto-walk belong to the caller.
import * as THREE from 'three';

const KEYS = { KeyW: 'f', ArrowUp: 'f', KeyS: 'b', ArrowDown: 'b', KeyA: 'l', ArrowLeft: 'l', KeyD: 'r', ArrowRight: 'r',
  Space: 'u', KeyE: 'u', ControlLeft: 'd', ControlRight: 'd', KeyQ: 'd', ShiftLeft: 's', ShiftRight: 's' };
const typing = (e) => e.target.closest?.('input, select, textarea, [contenteditable]');
export const damp = (a, b, k, dt) => a + (b - a) * (1 - Math.exp(-k * dt));   // same result at any frame rate

// o: { onPick(clientX, clientY), onHover(clientX, clientY), onMove() (WASD / stick used), onLook() (view turned
//      by the user), onEscape() (Esc while unlocked), onLockChange(locked) }
export function createFirstPerson(camera, dom, o) {
  const SPEED = 1.7, SPRINT = 1.8, ACCEL = 9, FRICTION = 7, CLIMB = 1.2;
  const SENS = 0.0022, DRAG = 0.0042, STICK_R = 48;
  const fp = { active: false, locked: false, canLock: 'requestPointerLock' in dom, autorun: false, bob: true,
    eye: 1.6, y: 1.6, ground: 0, ceil: 3, vel: new THREE.Vector2(), fov0: camera.fov };
  const keys = new Set(), ptrs = new Map();
  const euler = new THREE.Euler(0, 0, 0, 'YXZ'), fwd = new THREE.Vector3();
  let unlockedAt = 0, legacy = false, stick = null, phase = 0, bobAmt = 0;

  fp.turn = (dx, dy) => {
    euler.setFromQuaternion(camera.quaternion);
    euler.y -= dx;
    euler.x = Math.max(-1.5, Math.min(1.5, euler.x - dy));
    euler.z = 0;
    camera.quaternion.setFromEuler(euler);
    o.onLook?.();
  };

  // ------------------------------------------------ pointer lock (Esc always releases it; the browser enforces that)
  const failed = (err) => {
    // Chrome refuses a re-lock for about a second after Esc; anything else means no lock here, so drag instead
    if (err?.name === 'SecurityError' && performance.now() - unlockedAt < 1500) return;
    fp.canLock = false;
    o.onLockChange?.(false);
  };
  fp.lock = () => {
    if (!fp.canLock || fp.locked) return;
    try {
      const p = dom.requestPointerLock({ unadjustedMovement: true });   // raw mouse, no OS acceleration
      legacy = !p;
      p?.catch((err) => (err.name === 'NotSupportedError' ? dom.requestPointerLock()?.catch(failed) : failed(err)));
    } catch (err) { failed(err); }
  };
  fp.unlock = () => { if (document.pointerLockElement === dom) document.exitPointerLock(); };
  document.addEventListener('pointerlockchange', () => {
    const was = fp.locked;
    fp.locked = document.pointerLockElement === dom;
    if (was && !fp.locked) unlockedAt = performance.now();
    if (was !== fp.locked) o.onLockChange?.(fp.locked);
  });
  document.addEventListener('pointerlockerror', () => legacy && failed());

  // ------------------------------------------------ mouse + touch
  const centre = () => { const r = dom.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
  const stickEl = document.createElement('div');
  stickEl.className = 'fp-stick'; stickEl.hidden = true; stickEl.innerHTML = '<i></i>';
  dom.parentElement.appendChild(stickEl);
  // on touch screens a resting stick shows where to put your thumb (any touch in the left 40% steers from there)
  const ghost = document.createElement('div');
  ghost.className = 'fp-ghost'; ghost.hidden = true; ghost.innerHTML = '<i></i><span>Move</span>';
  dom.parentElement.appendChild(ghost);
  const coarse = matchMedia('(pointer: coarse)');
  function setStick(e) {
    let dx = e.clientX - stick.x, dy = e.clientY - stick.y;
    const d = Math.hypot(dx, dy);
    if (d > STICK_R) { dx *= STICK_R / d; dy *= STICK_R / d; }
    const m = Math.min(1, d / STICK_R);
    stick.v = m < 0.15 ? [0, 0] : [dx / STICK_R, -dy / STICK_R];    // dead zone
    stickEl.firstChild.style.transform = `translate(${dx}px, ${dy}px)`;
  }

  dom.addEventListener('pointerdown', (e) => {
    if (!fp.active) return;
    if (fp.locked) { if (e.button === 0) o.onPick?.(...centre()); return; }
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const r = dom.getBoundingClientRect();
    const isStick = e.pointerType !== 'mouse' && !stick && e.clientX - r.left < r.width * 0.4;
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY, t: performance.now(), moved: 0, stick: isStick });
    if (isStick) {
      stick = { id: e.pointerId, x: e.clientX, y: e.clientY, v: [0, 0] };
      Object.assign(stickEl.style, { left: e.clientX - r.left + 'px', top: e.clientY - r.top + 'px' });
      stickEl.hidden = false; setStick(e);
    }
    dom.setPointerCapture(e.pointerId);
  });
  dom.addEventListener('pointermove', (e) => {
    if (!fp.active) return;
    if (fp.locked) {
      // some platforms report a huge jump on the first event after locking; drop those
      if (Math.abs(e.movementX) < 300 && Math.abs(e.movementY) < 300) fp.turn(e.movementX * SENS, e.movementY * SENS);
      return;
    }
    const p = ptrs.get(e.pointerId);
    if (!p) { if (e.pointerType === 'mouse' && !fp.canLock) o.onHover?.(e.clientX, e.clientY); return; }
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY; p.moved += Math.abs(dx) + Math.abs(dy);
    if (p.stick) { setStick(e); if (p.moved > 6) o.onMove?.(); }
    else fp.turn(dx * DRAG, dy * DRAG);
  });
  const up = (e, cancel) => {
    const p = ptrs.get(e.pointerId);
    if (!p) return;
    ptrs.delete(e.pointerId);
    try { dom.releasePointerCapture(e.pointerId); } catch {}
    if (p.stick) { stick = null; stickEl.hidden = true; }
    if (cancel || p.moved > 6 || performance.now() - p.t > 500) return;
    // a click: lock the mouse if we can, otherwise (touch, no lock) walk to the spot
    if (e.pointerType === 'mouse' && fp.canLock) fp.lock();
    else o.onPick?.(e.clientX, e.clientY);
  };
  dom.addEventListener('pointerup', (e) => up(e));
  dom.addEventListener('pointercancel', (e) => up(e, true));

  // ------------------------------------------------ keys (never while typing in a field)
  addEventListener('keydown', (e) => {
    if (!fp.active || typing(e) || e.altKey || e.metaKey) return;
    if (e.code === 'Escape') {
      // the Esc that released the lock must not also leave walk mode
      if (!fp.locked && performance.now() - unlockedAt > 300) o.onEscape?.();
      return;
    }
    if (e.code === 'KeyR' && !e.ctrlKey) {
      if (!e.repeat) { fp.autorun = !fp.autorun; if (fp.autorun) o.onMove?.(); }
      return e.preventDefault();
    }
    const k = KEYS[e.code];
    if (!k) return;
    keys.add(k); e.preventDefault();
    if (k === 'f' || k === 'b') fp.autorun = false;
    if ('fblr'.includes(k)) o.onMove?.();
  });
  addEventListener('keyup', (e) => { const k = KEYS[e.code]; if (k) keys.delete(k); });
  addEventListener('blur', () => keys.clear());
  document.addEventListener('focusin', (e) => { if (typing(e)) keys.clear(); });

  fp.reset = () => {
    keys.clear(); ptrs.clear(); stick = null; stickEl.hidden = true;
    fp.autorun = false; fp.vel.set(0, 0); bobAmt = 0;
  };
  fp.sprinting = () => keys.has('s');

  // Free movement for one frame. collide(x, z) -> [x, z] keeps the body out of walls and furniture.
  fp.move = (dt, collide) => {
    camera.getWorldDirection(fwd); fwd.y = 0;
    if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, -1);
    fwd.normalize();
    let ix = (keys.has('r') ? 1 : 0) - (keys.has('l') ? 1 : 0), iz = (keys.has('f') || fp.autorun ? 1 : 0) - (keys.has('b') ? 1 : 0);
    if (stick) { ix += stick.v[0]; iz += stick.v[1]; }
    const m = Math.hypot(ix, iz);
    if (m > 1) { ix /= m; iz /= m; }                    // diagonals are no faster
    const top = SPEED * (keys.has('s') ? SPRINT : 1);
    const wx = (fwd.x * iz - fwd.z * ix) * top, wz = (fwd.z * iz + fwd.x * ix) * top;
    const k = wx || wz ? ACCEL : FRICTION;
    fp.vel.set(damp(fp.vel.x, wx, k, dt), damp(fp.vel.y, wz, k, dt));
    if (!wx && !wz && fp.vel.lengthSq() < 1e-4) fp.vel.set(0, 0);
    const v = fp.vel.length();
    if (v && dt > 0) {
      const ox = camera.position.x, oz = camera.position.z;
      const [nx, nz] = collide(ox + fp.vel.x * dt, oz + fp.vel.y * dt);
      camera.position.x = nx; camera.position.z = nz;
      // keep only the part of the velocity that happened, so you slide along walls instead of sticking
      const ax = (nx - ox) / dt, az = (nz - oz) / dt;
      if (Math.hypot(ax, az) < v) fp.vel.set(ax, az);
    }
    if (keys.has('u')) fp.eye += CLIMB * dt;
    if (keys.has('d')) fp.eye -= CLIMB * dt;
  };

  // Eye height, head bob and FOV for one frame, at the given ground speed (m/s).
  fp.pose = (dt, speed) => {
    const showGhost = fp.active && coarse.matches && !stick;
    if (ghost.hidden === showGhost) ghost.hidden = !showGhost;
    fp.eye = Math.max(0.3, Math.min(fp.ceil - 0.15 - fp.ground, fp.eye));
    fp.y = damp(fp.y, fp.eye + fp.ground, 10, dt);     // ground: floor height under you (stages, stepped seating)
    bobAmt = damp(bobAmt, fp.bob ? Math.min(1, speed / SPEED) : 0, 6, dt);
    phase += dt * speed * Math.PI * 2 / 1.4;            // one bob per step, ~0.7 m strides
    camera.position.y = fp.y + 0.02 * bobAmt * Math.sin(2 * phase);
    const fov = fp.fov0 + (fp.bob && keys.has('s') && speed > SPEED * 1.1 ? 7 : 0);
    if (Math.abs(camera.fov - fov) > 0.01) { camera.fov = damp(camera.fov, fov, 6, dt); camera.updateProjectionMatrix(); }
  };
  fp.restoreFov = () => { camera.fov = fp.fov0; camera.updateProjectionMatrix(); };
  return fp;
}
