import { XMLParser } from 'fast-xml-parser';
import { clamp, scaleBoundsToImage } from './coords.js';

const BOUNDS_RE = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/;

const HYBRID_VIEW_CLASSES = [
  'WebView',
  'FlutterView',
  'SurfaceView',
  'GLSurfaceView',
  'UnityPlayer',
  'TextureView',
  'XWalkView',
];

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseAttributeValue: false,
  trimValues: false,
  isArray: (tagName) => tagName === 'node',
});

export function parseBounds(boundsStr) {
  if (!boundsStr) return null;
  if (typeof boundsStr === 'object' && typeof boundsStr.x1 === 'number') {
    const { x1, y1, x2, y2 } = boundsStr;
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
  const m = BOUNDS_RE.exec(String(boundsStr));
  if (!m) return null;
  const x1 = Number(m[1]);
  const y1 = Number(m[2]);
  const x2 = Number(m[3]);
  const y2 = Number(m[4]);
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

function getAttr(node, name) {
  return node?.[`@_${name}`] ?? node?.[name] ?? '';
}

function isTrue(val) {
  return val === true || val === 'true';
}

function isZeroOrOffscreen(bounds, displaySize) {
  if (!bounds || bounds.w <= 0 || bounds.h <= 0) return true;
  if (!displaySize) return false;
  const { width, height } = displaySize;
  return bounds.x2 <= 0 || bounds.y2 <= 0 || bounds.x1 >= width || bounds.y1 >= height;
}

function clipBoundsToDisplay(bounds, displaySize) {
  if (!displaySize) return bounds;
  const x1 = clamp(bounds.x1, 0, displaySize.width);
  const y1 = clamp(bounds.y1, 0, displaySize.height);
  const x2 = clamp(bounds.x2, 0, displaySize.width);
  const y2 = clamp(bounds.y2, 0, displaySize.height);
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

function isSystemUiShadeExpanded(rootNodes, currentActivity = '', displaySize = { width: 1080, height: 2400 }) {
  if (/NotificationShade|StatusBar|QuickSettings|Keyguard|SystemUI/i.test(currentActivity || '')) {
    return true;
  }
  const topBarLimit = Math.round(displaySize.height * 0.08);
  const navBarLimit = Math.round(displaySize.height * 0.91);
  let hasMiddleSystemUi = false;

  function scan(nodes) {
    if (!Array.isArray(nodes) || hasMiddleSystemUi) return;
    for (const n of nodes) {
      const pkg = String(getAttr(n, 'package') || '');
      const resId = String(getAttr(n, 'resource-id') || '');
      if (pkg === 'com.android.systemui') {
        if (/notification_stack_scroller|qs_panel|quick_settings|notification_panel/i.test(resId)) {
          hasMiddleSystemUi = true;
          return;
        }
        const b = parseBounds(getAttr(n, 'bounds'));
        const text = String(getAttr(n, 'text') || '').trim();
        if (b && text && b.y1 > topBarLimit && b.y2 < navBarLimit && b.h > 40) {
          hasMiddleSystemUi = true;
          return;
        }
      }
      if (Array.isArray(n.node)) scan(n.node);
    }
  }
  scan(rootNodes);
  return hasMiddleSystemUi;
}

/**
 * Redact password nodes unconditionally BEFORE any aggregation or formatting.
 */
function extractSafeLabels(node) {
  const isPassword = isTrue(getAttr(node, 'password'));
  if (isPassword) {
    return {
      isPassword: true,
      text: '[REDACTED_PASSWORD]',
      desc: '',
    };
  }
  return {
    isPassword: false,
    text: String(getAttr(node, 'text') || '').trim(),
    desc: String(getAttr(node, 'content-desc') || getAttr(node, 'desc') || '').trim(),
  };
}

/**
 * Collect labels from non-clickable, non-editable descendants to aggregate upward
 * into a clickable parent container.
 */
function collectAggregatedDescendantLabels(children, { skipSystemUi, displaySize }) {
  const texts = [];
  const descs = [];

  function walk(nodes) {
    if (!Array.isArray(nodes)) return;
    for (const child of nodes) {
      const pkg = String(getAttr(child, 'package') || '');
      if (skipSystemUi && pkg === 'com.android.systemui') continue;

      const rawBounds = parseBounds(getAttr(child, 'bounds'));
      if (isZeroOrOffscreen(rawBounds, displaySize)) continue;

      const className = String(getAttr(child, 'class') || '').split('.').pop() || '';
      const clickable = isTrue(getAttr(child, 'clickable'));
      const editable = className.includes('EditText') || isTrue(getAttr(child, 'editable'));
      const scrollable = isTrue(getAttr(child, 'scrollable'));
      const { isPassword, text, desc } = extractSafeLabels(child);

      // Do not swallow independently interactive or password child widgets
      if (clickable || editable || scrollable || isPassword) {
        continue;
      }

      if (text && !texts.includes(text)) texts.push(text);
      if (desc && desc !== text && !descs.includes(desc)) descs.push(desc);

      if (Array.isArray(child.node)) {
        walk(child.node);
      }
    }
  }

  walk(children);
  return { texts, descs };
}

function computePriority(el) {
  if (el.editable) return 40;
  if (el.clickable) return 30;
  if (el.scrollable) return 20;
  if (el.text || el.desc) return 10;
  return 5;
}

/**
 * Parse Android uiautomator XML with:
 *  - fast-xml-parser structured hierarchy parsing
 *  - password="true" forced redaction to "[REDACTED_PASSWORD]"
 *  - non-clickable descendant text aggregation into clickable parent
 *  - zero-area, off-screen, and non-expanded systemui pruning
 *  - interaction-priority truncation (editable > clickable > scrollable > labeled)
 *  - bounds scaling into returned screenshot pixel coordinates
 *  - WebView/Flutter/Game vision fallback detection
 */
export function parseUiAutomatorXml(
  xml,
  {
    maxElements = 120,
    displaySize = { width: 1080, height: 2400 },
    imageSize = null,
    currentActivity = '',
  } = {}
) {
  if (!xml || typeof xml !== 'string' || !xml.trim()) {
    return { elements: [], visionFallbackRecommended: false, prunedCounts: { zeroOrOffscreen: 0, systemUi: 0, aggregatedChildren: 0 } };
  }

  let parsed;
  try {
    parsed = xmlParser.parse(xml);
  } catch {
    return { elements: [], visionFallbackRecommended: true, prunedCounts: { zeroOrOffscreen: 0, systemUi: 0, aggregatedChildren: 0 } };
  }

  const hierarchy = parsed?.hierarchy;
  const rootNodes = Array.isArray(hierarchy?.node)
    ? hierarchy.node
    : hierarchy?.node
      ? [hierarchy.node]
      : [];

  const shadeExpanded = isSystemUiShadeExpanded(rootNodes, currentActivity, displaySize);
  const skipSystemUi = !shadeExpanded;

  const candidates = [];
  const seen = new Set();
  const prunedCounts = { zeroOrOffscreen: 0, systemUi: 0, aggregatedChildren: 0 };
  let hasLargeHybridContainer = false;
  const screenArea = Math.max(1, displaySize.width * displaySize.height);

  function visit(nodes, absorbedByClickableParent = false) {
    if (!Array.isArray(nodes)) return;

    for (const node of nodes) {
      const pkg = String(getAttr(node, 'package') || '');
      if (skipSystemUi && pkg === 'com.android.systemui') {
        prunedCounts.systemUi++;
        continue;
      }

      const rawBounds = parseBounds(getAttr(node, 'bounds'));
      if (isZeroOrOffscreen(rawBounds, displaySize)) {
        prunedCounts.zeroOrOffscreen++;
        continue;
      }

      const clippedBounds = clipBoundsToDisplay(rawBounds, displaySize);
      if (!clippedBounds) {
        prunedCounts.zeroOrOffscreen++;
        continue;
      }

      const className = String(getAttr(node, 'class') || '').split('.').pop() || 'View';
      const rawResId = String(getAttr(node, 'resource-id') || '').trim();
      const resourceId = rawResId.includes(':id/') ? rawResId.split(':id/')[1] : rawResId;

      const clickable = isTrue(getAttr(node, 'clickable'));
      const scrollable = isTrue(getAttr(node, 'scrollable'));
      const { isPassword, text: ownText, desc: ownDesc } = extractSafeLabels(node);
      const editable = isPassword || className.includes('EditText');
      const enabled = getAttr(node, 'enabled') !== 'false';
      const checked = isTrue(getAttr(node, 'checked'));

      // Check for large WebView / Flutter / Game container
      if (
        HYBRID_VIEW_CLASSES.some((hc) => className.includes(hc)) &&
        clippedBounds.w * clippedBounds.h >= screenArea * 0.45
      ) {
        hasLargeHybridContainer = true;
      }

      const children = Array.isArray(node.node) ? node.node : [];

      // If this non-interactive node was already aggregated into a clickable ancestor, skip emitting it
      if (absorbedByClickableParent && !clickable && !editable && !scrollable && !isPassword) {
        prunedCounts.aggregatedChildren++;
        visit(children, true);
        continue;
      }

      let finalText = ownText;
      let finalDesc = ownDesc;
      let childAbsorbedMode = absorbedByClickableParent;

      if (clickable && !isPassword && children.length > 0) {
        const agg = collectAggregatedDescendantLabels(children, { skipSystemUi, displaySize });
        const mergedTexts = [];
        if (ownText) mergedTexts.push(ownText);
        for (const t of agg.texts) {
          if (!mergedTexts.includes(t)) mergedTexts.push(t);
        }
        finalText = mergedTexts.join(' ');

        const mergedDescs = [];
        if (ownDesc && ownDesc !== finalText) mergedDescs.push(ownDesc);
        for (const d of agg.descs) {
          if (d !== finalText && !mergedDescs.includes(d)) mergedDescs.push(d);
        }
        finalDesc = mergedDescs.join(' ');
        childAbsorbedMode = true;
      }

      const isMeaningful =
        clickable ||
        editable ||
        scrollable ||
        isPassword ||
        Boolean(finalText) ||
        Boolean(finalDesc);

      if (isMeaningful) {
        const scaledBounds = imageSize
          ? scaleBoundsToImage(clippedBounds, displaySize, imageSize)
          : clippedBounds;

        if (scaledBounds) {
          const dedupKey = `${scaledBounds.cx},${scaledBounds.cy},${finalText},${finalDesc},${resourceId},${clickable}`;
          if (!seen.has(dedupKey)) {
            seen.add(dedupKey);
            const el = {
              id: 0,
              text: finalText,
              desc: finalDesc,
              resourceId,
              fullResourceId: rawResId,
              className,
              packageName: pkg,
              clickable,
              scrollable,
              editable,
              password: isPassword,
              enabled,
              checked,
              bounds: scaledBounds,
              _priority: 0,
            };
            el._priority = computePriority(el);
            candidates.push(el);
          }
        }
      }

      visit(children, childAbsorbedMode);
    }
  }

  visit(rootNodes, false);

  // Truncate by interaction priority (editable > clickable > scrollable > labeled)
  let kept = candidates;
  if (kept.length > maxElements) {
    kept = [...candidates]
      .sort((a, b) => {
        if (b._priority !== a._priority) return b._priority - a._priority;
        if (a.bounds.y1 !== b.bounds.y1) return a.bounds.y1 - b.bounds.y1;
        return a.bounds.x1 - b.bounds.x1;
      })
      .slice(0, maxElements);
  }

  // Re-sort kept items into natural visual reading order (top-to-bottom, left-to-right)
  kept.sort((a, b) => {
    if (Math.abs(a.bounds.y1 - b.bounds.y1) > 12) return a.bounds.y1 - b.bounds.y1;
    return a.bounds.x1 - b.bounds.x1;
  });

  const elements = kept.map((el, idx) => {
    const { _priority, ...clean } = el;
    return { ...clean, id: idx + 1 };
  });

  const interactiveCount = elements.filter((e) => e.clickable || e.editable).length;
  const visionFallbackRecommended =
    (interactiveCount < 3 && hasLargeHybridContainer) || elements.length === 0;

  return {
    elements,
    visionFallbackRecommended,
    prunedCounts,
  };
}

/**
 * Normalize Companion/Mock JSON nodes into the same screenshot-pixel indexed schema,
 * preserving password redaction and interaction-priority truncation.
 */
export function normalizeCompanionElements(
  rawNodes = [],
  { maxElements = 120, displaySize = null, imageSize = null } = {}
) {
  const candidates = [];
  for (const node of rawNodes) {
    const rawBounds = parseBounds(node.bounds);
    if (!rawBounds) continue;
    if (displaySize && isZeroOrOffscreen(rawBounds, displaySize)) continue;

    const scaledBounds =
      displaySize && imageSize ? scaleBoundsToImage(rawBounds, displaySize, imageSize) : rawBounds;
    if (!scaledBounds) continue;

    const isPassword = isTrue(node.password);
    const text = isPassword ? '[REDACTED_PASSWORD]' : String(node.text || '').trim();
    const desc = isPassword ? '' : String(node.desc || node.contentDesc || '').trim();
    const rawResId = String(node.resourceId || '').trim();
    const resourceId = rawResId.includes(':id/') ? rawResId.split(':id/')[1] : rawResId;

    const el = {
      id: 0,
      text,
      desc,
      resourceId,
      fullResourceId: rawResId,
      className: String(node.className || 'View').split('.').pop(),
      packageName: String(node.packageName || ''),
      clickable: Boolean(node.clickable),
      scrollable: Boolean(node.scrollable),
      editable: Boolean(node.editable || isPassword),
      password: isPassword,
      enabled: node.enabled !== false,
      checked: Boolean(node.checked),
      bounds: scaledBounds,
      _priority: 0,
    };
    el._priority = computePriority(el);
    candidates.push(el);
  }

  let kept = candidates;
  if (kept.length > maxElements) {
    kept = [...candidates]
      .sort((a, b) => b._priority - a._priority || a.bounds.y1 - b.bounds.y1)
      .slice(0, maxElements);
  }

  return kept.map((el, idx) => {
    const { _priority, ...clean } = el;
    return { ...clean, id: idx + 1 };
  });
}

/**
 * Format UI elements into a compact, LLM-friendly table using screenshot pixel coordinates.
 */
export function formatCompactTree(elements) {
  if (!elements || elements.length === 0) {
    return '(No interactive or labeled UI elements detected)';
  }
  return elements
    .map((el) => {
      const flags = [
        el.clickable ? 'click' : '',
        el.editable ? 'edit' : '',
        el.scrollable ? 'scroll' : '',
        el.password ? 'password' : '',
        el.checked ? 'checked' : '',
      ]
        .filter(Boolean)
        .join(',');
      const label = [
        el.text ? `text="${el.text}"` : '',
        el.desc && el.desc !== el.text ? `desc="${el.desc}"` : '',
        el.resourceId ? `id="${el.resourceId}"` : '',
      ]
        .filter(Boolean)
        .join(' ');
      return `[${el.id}] ${el.className} (${el.bounds.cx},${el.bounds.cy}) [${flags || 'view'}] ${label}`.trim();
    })
    .join('\n');
}

/**
 * Find an element from a snapshot by id, resourceId, or text/desc.
 */
export function findElement(elements, { elementId, text, resourceId } = {}) {
  if (!Array.isArray(elements) || elements.length === 0) return null;

  if (typeof elementId === 'number') {
    return elements.find((e) => e.id === elementId) || null;
  }

  if (resourceId) {
    const exact = elements.find(
      (e) => e.resourceId === resourceId || e.fullResourceId === resourceId
    );
    if (exact) return exact;
    const partial = elements.find(
      (e) =>
        e.resourceId.toLowerCase().includes(resourceId.toLowerCase()) ||
        e.fullResourceId.toLowerCase().includes(resourceId.toLowerCase())
    );
    if (partial) return partial;
  }

  if (text) {
    const target = text.trim().toLowerCase();
    const exact = elements.find(
      (e) => e.text.toLowerCase() === target || e.desc.toLowerCase() === target
    );
    if (exact) return exact;
    const matches = elements.filter(
      (e) => e.text.toLowerCase().includes(target) || e.desc.toLowerCase().includes(target)
    );
    if (matches.length > 0) {
      return matches.find((e) => e.clickable) || matches[0];
    }
  }

  return null;
}
