/** Geofencing helpers — this is what makes "the site is a project with a range" work. */

const EARTH_RADIUS_M = 6371000;
const toRad = (deg) => (deg * Math.PI) / 180;

/** Great-circle distance between two points, in metres (rounded). */
function distanceInMeters(a, b) {
  if (!isValidPoint(a) || !isValidPoint(b)) return null;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const h =
    Math.sin(dLat / 2) ** 2 + Math.sin(dLng / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
  return Math.round(2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h)));
}

function isValidPoint(p) {
  return (
    p &&
    typeof p.lat === 'number' &&
    typeof p.lng === 'number' &&
    Number.isFinite(p.lat) &&
    Number.isFinite(p.lng) &&
    Math.abs(p.lat) <= 90 &&
    Math.abs(p.lng) <= 180
  );
}

/** Parses { lat, lng, accuracy } out of a request body, or null. */
function readPoint(body = {}) {
  const lat = Number(body.lat ?? body.latitude);
  const lng = Number(body.lng ?? body.longitude);
  if (!isValidPoint({ lat, lng })) return null;
  const accuracy = Number(body.accuracy);
  return { lat, lng, accuracy: Number.isFinite(accuracy) ? accuracy : null };
}

/**
 * Is the point inside the project's attendance range?
 * @returns { inside, distance, radius }
 */
function checkRange(point, project) {
  const center = project?.location;
  const radius = Number(project?.radius ?? 0);
  const distance = distanceInMeters(point, center);
  if (distance === null) return { inside: false, distance: null, radius };
  return { inside: distance <= radius, distance, radius };
}

/**
 * Closest project to a point out of a list, with its distance.
 * Used by the punch screen to preselect the right site.
 */
function nearestProject(point, projects = []) {
  let best = null;
  for (const project of projects) {
    const { inside, distance, radius } = checkRange(point, project);
    if (distance === null) continue;
    if (!best || distance < best.distance) best = { project, inside, distance, radius };
  }
  return best;
}

module.exports = { distanceInMeters, isValidPoint, readPoint, checkRange, nearestProject };
