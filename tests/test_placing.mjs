// node tests/test_placing.mjs
import assert from 'node:assert/strict';
import { wallSnap, doorways, snapPoint, doorwayAt, corners, nearestOnWall } from '../web/placing.js';

// a 6 x 4 room, a door in the south wall (z = 0) from 2.0 to 2.9 m along it
const walls = [
  { x1: 0, z1: 0, x2: 6, z2: 0, openings: [[2, 2.9]] },
  { x1: 6, z1: 0, x2: 6, z2: 4, openings: [] },
  { x1: 6, z1: 4, x2: 0, z2: 4, openings: [] },
  { x1: 0, z1: 4, x2: 0, z2: 0, openings: [] },
];
const walkable = (x, z) => x > 0.2 && x < 5.8 && z > 0.2 && z < 3.8;

// near the south wall: on the line, 5 cm in, facing +z (yaw 0)
let s = wallSnap(walls, 4, 0.4, walkable);
assert.deepEqual(s.pos, [4, 0.05]); assert.equal(s.yaw, 0);
// clicking on the outside of the wall still faces the walkable side
s = wallSnap(walls, 4, -0.3, walkable);
assert.deepEqual(s.pos, [4, 0.05]); assert.equal(s.yaw, 0);
// east wall faces -x: yaw = atan2(-1, 0) = -pi/2
s = wallSnap(walls, 5.7, 2, walkable);
assert.deepEqual(s.pos, [5.95, 2]); assert.equal(s.yaw, -1.5708);
// no map: the side the cursor is on
s = wallSnap(walls, 3, 3.7);
assert.equal(s.pos[1], 3.95); assert.equal(Math.abs(s.yaw), 3.1416);
// out of reach
assert.equal(wallSnap(walls, 3, 2, walkable), null);

assert.equal(doorways(walls).length, 1);
assert.deepEqual(doorways(walls)[0].a, [2, 0]); assert.deepEqual(doorways(walls)[0].b, [2.9, 0]);
assert.equal(corners(walls).length, 8);
assert.equal(nearestOnWall(walls[0], 9, 1).t, 6);

// jamb snapping, corner snapping, alt (no call) and nothing in reach
assert.deepEqual(snapPoint(walls, 2.1, 0.1).pt, [2, 0]);
assert.equal(snapPoint(walls, 5.9, 0.1).kind, 'corner');
assert.equal(snapPoint(walls, 3.5, 0.1), null);
// the middle of a doorway is a doorway, its edge is a jamb
assert.ok(doorwayAt(walls, 2.45, 0.2));
assert.equal(doorwayAt(walls, 2.02, 0.05), null);
assert.equal(doorwayAt(walls, 2.45, 1.0), null);
console.log('ok');
