/**
 * Unified Screenshot Pixel Coordinate Space & Android Screen Rotation Transformer.
 *
 * External contract (Constraint 1):
 * - Every UI tree element bound/center, returned screenshot width/height, and
 *   incoming phone_tap / phone_swipe coordinate is strictly in the RETURNED
 *   SCREENSHOT'S pixel coordinate space.
 * - Internally, DeviceManager converts screenshot pixel coordinates back to
 *   display-oriented or physical-panel coordinates using scale + rotation.
 */

export function normalizeRotation(raw) {
  if (raw === 1 || raw === 90) return 90;
  if (raw === 2 || raw === 180) return 180;
  if (raw === 3 || raw === 270) return 270;
  const n = Number(raw);
  if (Number.isFinite(n)) {
    const mod = ((Math.round(n) % 360) + 360) % 360;
    if (mod === 90 || mod === 180 || mod === 270) return mod;
  }
  return 0;
}

export function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

/**
 * Given physical portrait panel size and rotation (0/90/180/270),
 * returns the current display orientation's logical width and height.
 */
export function getDisplaySize(physicalSize, rotation = 0) {
  const rot = normalizeRotation(rotation);
  const w = Math.max(1, Number(physicalSize?.width) || 1080);
  const h = Math.max(1, Number(physicalSize?.height) || 2400);
  if (rot === 90 || rot === 270) {
    return { width: h, height: w };
  }
  return { width: w, height: h };
}

/**
 * Scale raw UI tree bounds from displaySize into returned screenshot pixel coordinates.
 */
export function scaleBoundsToImage(bounds, sourceSize, imageSize) {
  if (!bounds) return null;
  const srcW = Math.max(1, Number(sourceSize?.width) || 1080);
  const srcH = Math.max(1, Number(sourceSize?.height) || 2400);
  const imgW = Math.max(1, Number(imageSize?.width) || srcW);
  const imgH = Math.max(1, Number(imageSize?.height) || srcH);

  const sx = imgW / srcW;
  const sy = imgH / srcH;

  const x1 = clamp(Math.round(bounds.x1 * sx), 0, imgW);
  const y1 = clamp(Math.round(bounds.y1 * sy), 0, imgH);
  const x2 = clamp(Math.round(bounds.x2 * sx), 0, imgW);
  const y2 = clamp(Math.round(bounds.y2 * sy), 0, imgH);
  if (x2 <= x1 || y2 <= y1) return null;

  return {
    x1,
    y1,
    x2,
    y2,
    cx: Math.round((x1 + x2) / 2),
    cy: Math.round((y1 + y2) / 2),
    w: x2 - x1,
    h: y2 - y1,
  };
}

/**
 * Convert a coordinate in the returned screenshot pixel space back into
 * the current display's logical pixel space.
 */
export function screenshotToDisplayCoords(x, y, imageSize, displaySize) {
  const imgW = Math.max(1, Number(imageSize?.width) || 1);
  const imgH = Math.max(1, Number(imageSize?.height) || 1);
  const dispW = Math.max(1, Number(displaySize?.width) || imgW);
  const dispH = Math.max(1, Number(displaySize?.height) || imgH);

  const dx = clamp(Math.round((Number(x) * dispW) / imgW), 0, dispW);
  const dy = clamp(Math.round((Number(y) * dispH) / imgH), 0, dispH);
  return { x: dx, y: dy };
}

/**
 * Convert a display-oriented coordinate (dx, dy) into physical panel coordinates
 * (px, py) following Android Surface.ROTATION_* (counter-clockwise) conventions:
 *  - 0°:   px = dx,          py = dy
 *  - 90°:  px = physW - dy,  py = dx
 *  - 180°: px = physW - dx,  py = physH - dy
 *  - 270°: px = dy,          py = physH - dx
 */
export function displayToPhysicalCoords(dx, dy, physicalSize, rotation = 0) {
  const rot = normalizeRotation(rotation);
  const physW = Math.max(1, Number(physicalSize?.width) || 1080);
  const physH = Math.max(1, Number(physicalSize?.height) || 2400);

  let px;
  let py;
  switch (rot) {
    case 90:
      px = physW - dy;
      py = dx;
      break;
    case 180:
      px = physW - dx;
      py = physH - dy;
      break;
    case 270:
      px = dy;
      py = physH - dx;
      break;
    case 0:
    default:
      px = dx;
      py = dy;
      break;
  }

  return {
    x: clamp(Math.round(px), 0, physW),
    y: clamp(Math.round(py), 0, physH),
  };
}

/**
 * End-to-end transform from returned screenshot pixel space into both
 * display-logical coordinates and physical-panel coordinates.
 */
export function resolveInputCoordinates(
  x,
  y,
  { imageSize, physicalSize, rotation = 0, usePhysicalCoords = false } = {}
) {
  const rot = normalizeRotation(rotation);
  const displaySize = getDisplaySize(physicalSize, rot);
  const effectiveImageSize = imageSize || displaySize;
  const display = screenshotToDisplayCoords(x, y, effectiveImageSize, displaySize);
  const physical = displayToPhysicalCoords(display.x, display.y, physicalSize || displaySize, rot);

  return {
    screenshot: { x: Math.round(Number(x)), y: Math.round(Number(y)) },
    display,
    physical,
    target: usePhysicalCoords ? physical : display,
    rotation: rot,
  };
}
