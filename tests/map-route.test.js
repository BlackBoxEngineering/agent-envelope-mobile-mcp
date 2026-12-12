import assert from 'node:assert/strict';
import test from 'node:test';

import { distanceMeters, mapRouteUri, validateMapRoute } from '../src/device/map-route.js';

const route = {
  routeId: 'route-1',
  origin: { latitudeE6: 52034400, longitudeE6: -774700 },
  destination: { latitudeE6: 51997700, longitudeE6: -740700 },
  travelMode: 'driving',
  startRadiusMeters: 500,
};

test('map routes validate bounded coordinates and produce a fixed HTTPS intent', () => {
  assert.deepEqual(validateMapRoute(route), route);
  assert.equal(
    mapRouteUri(route),
    'https://www.google.com/maps/dir/?api=1&destination=51.9977%2C-0.7407&travelmode=driving&dir_action=navigate',
  );
  assert.equal(distanceMeters(route.origin, route.origin), 0);
  assert.ok(distanceMeters(route.origin, route.destination) > 4_000);
});

test('map routes reject invalid coordinates, travel modes and GNSS tolerances', () => {
  assert.throws(() => validateMapRoute({ ...route, origin: { latitudeE6: 91_000_000, longitudeE6: 0 } }), /latitude/);
  assert.throws(() => validateMapRoute({ ...route, origin: { latitudeE6: 52.1, longitudeE6: 0 } }), /latitude/);
  assert.throws(() => validateMapRoute({ ...route, travelMode: 'teleport' }), /travel mode/);
  assert.throws(() => validateMapRoute({ ...route, startRadiusMeters: 100_000 }), /start radius/);
});
