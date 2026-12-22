// Decides whether a screenshot of the visible area already shows the whole page.

/**
 * @param {object|undefined} page What measureViewportInPage() returned, if it could run.
 * @param {number} page.contentWidth Width of everything the page can scroll to, in CSS pixels.
 * @param {number} page.contentHeight
 * @param {number} page.viewportWidth window.innerWidth, which includes a scrollbar.
 * @param {number} page.viewportHeight
 * @param {number} page.clientWidth Viewport width without a scrollbar.
 * @param {number} page.clientHeight
 * @param {number} page.scrollX
 * @param {number} page.scrollY
 * @param {number} page.pinchScale 1 unless the user pinch-zoomed in.
 * @param {number} page.devicePixelRatio
 * @param {'device'|'css'} resolution
 * @returns {boolean} False when unsure, so the caller uses the full-page capture.
 */
const MAX_PIXELS = 120_000_000;

export function fitsViewport(page, resolution) {
  if (!page) {
    return false;
  }
  // A scrollbar would show in the image and can cover content. Rounding at
  // fractional zoom can differ by 1 px; a scrollbar is always wider.
  const hasScrollbar =
    page.viewportWidth - page.clientWidth > 1 || page.viewportHeight - page.clientHeight > 1;
  const outputScale = resolution === 'css' ? 1 : page.devicePixelRatio;
  const withinBudget =
    page.viewportWidth * outputScale * page.viewportHeight * outputScale <= MAX_PIXELS;
  return (
    page.contentWidth <= page.viewportWidth &&
    page.contentHeight <= page.viewportHeight &&
    !hasScrollbar &&
    page.scrollX === 0 &&
    page.scrollY === 0 &&
    page.pinchScale === 1 &&
    withinBudget &&
    // Zoomed out below 100%, the screen has fewer pixels than a 1x image needs.
    (resolution !== 'css' || page.devicePixelRatio >= 1)
  );
}
