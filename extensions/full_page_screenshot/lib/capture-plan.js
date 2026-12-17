// Turns page metrics into one Page.captureScreenshot request.
// Larger images use too much memory to encode, copy, and decode reliably.
export const MAX_OUTPUT_PIXELS = 120e6;

// The largest scale s with (width*s + 1) * (height*s + 1) <= maxPixels, so the
// output stays under the budget however Chrome rounds each side.
function fitScale(width, height, maxPixels) {
  const area = width * height;
  const sides = width + height;
  return (-sides + Math.sqrt(sides * sides - 4 * area * (1 - maxPixels))) / (2 * area);
}

/**
 * @param {object} metrics
 * @param {number} metrics.cssWidth Page width in CSS pixels.
 * @param {number} metrics.cssHeight Page height in CSS pixels.
 * @param {number} metrics.devicePixelRatio Device pixels per CSS pixel (includes page zoom).
 * @param {number} [metrics.zoom] Page zoom. Chrome reads clip sizes in zoomed pixels.
 * @param {'device'|'css'} metrics.resolution 'device' keeps every device pixel; 'css' gives 1x.
 * @param {number} [metrics.maxPixels]
 * @returns {{ clip: { x: number, y: number, width: number, height: number, scale: number },
 *   outputWidth: number, outputHeight: number, downscalePercent: number|null }}
 */
export function planCapture({
  cssWidth,
  cssHeight,
  devicePixelRatio,
  zoom = 1,
  resolution,
  maxPixels = MAX_OUTPUT_PIXELS,
}) {
  const width = Math.max(1, Math.ceil(cssWidth));
  const height = Math.max(1, Math.ceil(cssHeight));
  const positive = (value) => (Number.isFinite(value) && value > 0 ? value : 1);
  const dpr = positive(devicePixelRatio);
  const wantedScale = resolution === 'css' ? 1 : dpr;
  const outputScale = Math.min(wantedScale, fitScale(width, height, maxPixels));
  return {
    // Measured in Chrome: the image is clip size * clip.scale * screen scale
    // factor, and content renders at clip.scale * devicePixelRatio per CSS pixel.
    clip: {
      x: 0,
      y: 0,
      width: width * positive(zoom),
      height: height * positive(zoom),
      scale: outputScale / dpr,
    },
    outputWidth: Math.ceil(width * outputScale),
    outputHeight: Math.ceil(height * outputScale),
    downscalePercent:
      outputScale < wantedScale ? Math.floor((outputScale / wantedScale) * 100) : null,
  };
}
