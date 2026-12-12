const TRAVEL_MODES = new Set(['driving', 'walking', 'bicycling', 'transit']);

function coordinate(value, minimum, maximum, label) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}

function point(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} is required`);
  return {
    latitudeE6: coordinate(value.latitudeE6, -90_000_000, 90_000_000, `${label} latitudeE6`),
    longitudeE6: coordinate(value.longitudeE6, -180_000_000, 180_000_000, `${label} longitudeE6`),
  };
}

export function validateMapRoute(route, routeId = route?.routeId) {
  if (typeof routeId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(routeId)) throw new Error('route id is invalid');
  if (!TRAVEL_MODES.has(route?.travelMode)) throw new Error('route travel mode is invalid');
  if (!Number.isSafeInteger(route.startRadiusMeters) || route.startRadiusMeters < 10 || route.startRadiusMeters > 10_000) {
    throw new Error('route start radius is invalid');
  }
  return {
    routeId,
    origin: point(route.origin, 'route origin'),
    destination: point(route.destination, 'route destination'),
    travelMode: route.travelMode,
    startRadiusMeters: route.startRadiusMeters,
  };
}

export function mapRouteUri(route) {
  const checked = validateMapRoute(route);
  const decimal = (value) => String(value / 1_000_000);
  const query = new URLSearchParams({
    api: '1',
    destination: `${decimal(checked.destination.latitudeE6)},${decimal(checked.destination.longitudeE6)}`,
    travelmode: checked.travelMode,
    dir_action: 'navigate',
  });
  return `https://www.google.com/maps/dir/?${query.toString()}`;
}

export function distanceMeters(first, second) {
  if (!first || !second) return null;
  const a = point(first, 'first point');
  const b = point(second, 'second point');
  const radians = (degrees) => degrees * Math.PI / 180;
  const latitudeDelta = radians((b.latitudeE6 - a.latitudeE6) / 1_000_000);
  const longitudeDelta = radians((b.longitudeE6 - a.longitudeE6) / 1_000_000);
  const latitudeA = radians(a.latitudeE6 / 1_000_000);
  const latitudeB = radians(b.latitudeE6 / 1_000_000);
  const haversine = Math.sin(latitudeDelta / 2) ** 2
    + Math.cos(latitudeA) * Math.cos(latitudeB) * Math.sin(longitudeDelta / 2) ** 2;
  return Math.round(6_371_000 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine)));
}
