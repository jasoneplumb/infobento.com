/**
 * Intent: Render a QR code bento box — label, thin outline, centered QR code
 * Context: Called by the main render() dispatcher for boxes with type 'qr'
 * Pattern: Pure function — reads LayoutBox + config, draws into frame buffer
 * Design: Uppercase label above, thin 1px outline around QR, quiet zone inside
 */

import qrcode from 'qrcode-generator';
import type { FrameBuffer } from '../index.js';
import type { LayoutBox, QRBoxConfig } from '@infobento/core';
import type { FontMetrics } from '../font-metrics.js';
import { setPixel, drawRect, drawText, GRAY_DARK } from '../draw.js';
import { measureText } from '../ttf-font.js';
import { fitFontSize } from '../wide.js';
import { drawBoxHeader } from './header.js';

/** Minimum quiet zone around QR code in modules (for scannability) */
const QUIET_ZONE_MODULES = 2;

/** Smallest font a caption is shrunk to before it is dropped: 60 % of the body size. */
function minCaptionFont(metrics: FontMetrics): number {
  return Math.round(metrics.bodySize * 0.6);
}

/**
 * intent: Pick the font for a caption drawn below the code
 * method: Start from the smaller of the body size and the room below, so a
 *   short label that fits horizontally is still shrunk to the available height
 *   (starting from the body size alone made `font <= room` fail for any room
 *   under the body size, even though the label fits at a size equal to the room)
 * returns: the font size, or 0 when even the smallest caption font does not fit
 */
export function belowCaptionFont(
  label: string,
  metrics: FontMetrics,
  bodyWidth: number,
  belowRoom: number,
): number {
  const font = fitFontSize(
    label,
    Math.min(metrics.bodySize, belowRoom),
    metrics.weight,
    bodyWidth,
    minCaptionFont(metrics),
  );
  return font <= belowRoom ? font : 0;
}

/**
 * intent: Render a complete QR code bento box into the frame buffer
 * method: Uppercase label, thin 1px outline around QR, centered scaled QR with quiet zone
 * effect: Fills the allocated LayoutBox region with a scannable QR code
 */
export function renderQRBox(
  fb: FrameBuffer,
  layout: LayoutBox,
  config: QRBoxConfig,
  metrics: FontMetrics,
  showHeaders = true,
): void {
  const { x, y, width, height } = layout;
  let cy = y + metrics.pad;

  if (showHeaders) cy = drawBoxHeader(fb, layout, metrics);

  // Body area below label
  const bodyX = x + metrics.pad;
  const bodyY = cy;
  const bodyWidth = width - metrics.pad * 2;
  const bodyHeight = height - (cy - y) - metrics.pad;

  if (bodyHeight <= 0 || bodyWidth <= 0) return;

  // Generate QR code — type 0 = auto-detect version, 'M' = medium error correction
  const qr = qrcode(0, 'M');
  qr.addData(config.url);
  qr.make();

  const moduleCount = qr.getModuleCount();
  const totalModules = moduleCount + QUIET_ZONE_MODULES * 2;

  // Scale to fill available space while maintaining square pixels
  const availableSize = Math.min(bodyWidth, bodyHeight);
  // Reserve 2px for the outline border on each side
  const innerSize = availableSize - 4;
  const scale = Math.max(1, Math.floor(innerSize / totalModules));

  // Total rendered size of QR (including quiet zone)
  const qrSize = totalModules * scale;

  // Outline size = QR size + 2px border on each side
  const outlineSize = qrSize + 4;

  // The QR is square, so a box wider or taller than it has room to spare. Spend
  // that on a caption (the URL without its scheme): beside the code when the box
  // is wide, below it when the box is tall, centred as one group; no caption
  // when it would not fit (the code itself is never shrunk for it).
  const label = config.url.replace(/^https?:\/\//i, '');
  const gap = metrics.pad;
  const sideRoom = bodyWidth - outlineSize - gap;
  const belowRoom = bodyHeight - outlineSize - gap;
  const sideFont = fitFontSize(
    label,
    metrics.bodySize,
    metrics.weight,
    sideRoom,
    minCaptionFont(metrics),
  );
  const belowFont = belowCaptionFont(label, metrics, bodyWidth, belowRoom);
  const sideFits = sideRoom > 0 && measureText(label, sideFont, metrics.weight) <= sideRoom;
  const belowFits = belowFont > 0;
  const labelFont = sideFits ? sideFont : belowFont;
  const labelWidth = measureText(label, labelFont, metrics.weight);
  const labelBeside = sideFits;
  const labelBelow = !sideFits && belowFits;

  // Center the code (plus its caption, if any) within the body area
  const groupWidth = labelBeside ? outlineSize + gap + labelWidth : outlineSize;
  const groupHeight = labelBelow ? outlineSize + gap + labelFont : outlineSize;
  const outlineX = bodyX + Math.floor((bodyWidth - groupWidth) / 2);
  const outlineY = bodyY + Math.floor((bodyHeight - groupHeight) / 2);
  if (labelBeside) {
    const labelY = outlineY + Math.floor((outlineSize - labelFont) / 2);
    drawText(
      fb,
      outlineX + outlineSize + gap,
      labelY,
      label,
      labelWidth,
      GRAY_DARK,
      labelFont,
      metrics.weight,
    );
  } else if (labelBelow) {
    const labelX = bodyX + Math.floor((bodyWidth - labelWidth) / 2);
    drawText(
      fb,
      labelX,
      outlineY + outlineSize + gap,
      label,
      labelWidth,
      GRAY_DARK,
      labelFont,
      metrics.weight,
    );
  }

  // Draw thin 1px outline around the QR code
  drawRect(fb, outlineX, outlineY, outlineSize, outlineSize);

  // QR data starts inside the outline + quiet zone
  const dataOffsetX = outlineX + 2 + QUIET_ZONE_MODULES * scale;
  const dataOffsetY = outlineY + 2 + QUIET_ZONE_MODULES * scale;

  for (let row = 0; row < moduleCount; row++) {
    for (let col = 0; col < moduleCount; col++) {
      if (qr.isDark(row, col)) {
        // Fill a scale×scale block for each dark module
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            setPixel(fb, dataOffsetX + col * scale + dx, dataOffsetY + row * scale + dy);
          }
        }
      }
    }
  }
}
