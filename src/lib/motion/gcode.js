import { firmwareCommands } from '../machine/firmwareCommands.js';

export const defaultAxisMap = {
  X: "X",
  Y: "Y",
  Z: "Z",
  R: "A", // map rotation to "A" by default; change to "E" or custom if your firmware needs it
};

export const defaultFeeds = {
  travel: { X: 2000, Y: 2000, Z: 400, R: 400 }, // mm/min — smooth travel, avoids jerk on acceleration
  work: { X: 1500, Y: 1500, Z: 300, R: 600 },
};

export function header({ units = "mm", absolute = true } = {}) {
  const lines = [];
  lines.push(units === "in" ? "G20" : "G21");
  lines.push(absolute ? "G90" : "G91");
  return lines;
}

export function setAbsolute(on = true) {
  return [on ? "G90" : "G91"];
}

export function setWorkZero({ x, y, z, r }, axisMap = defaultAxisMap) {
  const parts = [];
  if (x !== undefined) parts.push(`${axisMap.X}0`);
  if (y !== undefined) parts.push(`${axisMap.Y}0`);
  if (z !== undefined) parts.push(`${axisMap.Z}0`);
  if (r !== undefined) parts.push(`${axisMap.R}0`);
  return parts.length ? [`G92 ${parts.join(" ")}`] : [];
}

export function home({ x = true, y = true, z = true, r = false } = {}, axisMap = defaultAxisMap) {
  // If homing everything, use global home
  if (x && y && z) return [firmwareCommands.home];
  
  const cmds = [];
  if (x) cmds.push(firmwareCommands.homeX);
  if (y) cmds.push(firmwareCommands.homeY);
  if (z) cmds.push(firmwareCommands.homeZ);
  return cmds.filter(c => c);
}

export function moveAbs({ x, y, z, r, feed }, axisMap = defaultAxisMap) {
  const parts = [];
  if (x !== undefined) parts.push(`${axisMap.X}${fmt(x)}`);
  if (y !== undefined) parts.push(`${axisMap.Y}${fmt(y)}`);
  if (z !== undefined) parts.push(`${axisMap.Z}${fmt(z)}`);
  if (r !== undefined) parts.push(`${axisMap.R}${fmt(r)}`);
  if (!parts.length) return [];
  const f = feed != null ? ` F${Math.max(1, Math.round(feed))}` : "";
  return [`G1 ${parts.join(" ")}${f}`];
}

export function jogRel({ dx, dy, dz, dr, feed }, axisMap = defaultAxisMap) {
  const parts = [];
  if (dx) parts.push(`${axisMap.X}${fmt(dx)}`);
  if (dy) parts.push(`${axisMap.Y}${fmt(dy)}`);
  if (dz) parts.push(`${axisMap.Z}${fmt(dz)}`);
  if (dr) parts.push(`${axisMap.R}${fmt(dr)}`);
  if (!parts.length) return [];
  const f = feed != null ? ` F${Math.max(1, Math.round(feed))}` : "";
  // IMPORTANT: G91 and G1 are returned as SEPARATE array elements.
  // Each element is sent as its own writeLine() call so the firmware serial
  // parser receives them on separate lines — prevents command merging that
  // causes sudden uncontrolled motion (jerk).
  return ['G91', `G1 ${parts.join(" ")}${f}`];
}

export function dwell(ms = 50) {
  // GRBL G4 P parameter is in SECONDS (e.g. 250 ms -> G4 P0.250)
  const sec = (Math.max(0, Number(ms) || 0) / 1000).toFixed(3);
  return [`G4 P${sec}`];
}

function fmt(n) {
  // Keep 3 decimals max to avoid long floats
  return Number(n).toFixed(3).replace(/\.?0+$/, "");
}

export function dispensePoint({
  x, y,
  zWork = 0.5,
  zSafe = 5,
  feedXY = 1500,
  feedZ = 500,
  dwellMs = 0,
  valveOnCmd = 'M3 S255', // RAMPS 1.4 GRBL: Servo D4 HIGH → 983A valve OPEN
  valveOffCmd = 'M5',     // RAMPS 1.4 GRBL: Servo D4 LOW  → 983A valve CLOSE
  axisMap = defaultAxisMap
}) {
  const cmds = [];
  // Move to location at safe height
  cmds.push(...moveAbs({ x, y, z: zSafe, feed: feedXY }, axisMap));

  // Move down to work height
  cmds.push(...moveAbs({ z: zWork, feed: feedZ }, axisMap));

  // Valve ON
  cmds.push(valveOnCmd);

  // Dwell
  if (dwellMs > 0) cmds.push(...dwell(dwellMs));

  // Valve OFF
  cmds.push(valveOffCmd);

  // Retract to safe height
  cmds.push(...moveAbs({ z: zSafe, feed: feedZ }, axisMap));

  return cmds;
}

/**
 * Dispense a continuous paste bead along the pad's longer axis.
 * Valve opens at the start position, machine moves to the end while dispensing, then valve closes.
 *
 * @param {string} beadAxis - 'X' or 'Y' — the axis to travel along
 * @param {number} beadLength - full length of the bead in mm (use pad.height or pad.width)
 * @param {number} feedBead - feed rate while dispensing (mm/min) — slower = more paste
 */
export function dispenseBead({
  x, y,
  beadLength,
  beadAxis = 'Y',
  zWork = 0.5,
  zSafe = 5,
  feedXY = 1500,
  feedZ = 500,
  feedBead = 500,
  preFlowMs = 0,
  valveOnCmd = 'M3 S255', // RAMPS 1.4 GRBL: Servo D4 HIGH → 983A valve OPEN
  valveOffCmd = 'M5',     // RAMPS 1.4 GRBL: Servo D4 LOW  → 983A valve CLOSE
  axisMap = defaultAxisMap
}) {
  const cmds = [];
  const half = beadLength / 2;

  const startX = beadAxis === 'X' ? x - half : x;
  const startY = beadAxis === 'Y' ? y - half : y;
  const endX   = beadAxis === 'X' ? x + half : x;
  const endY   = beadAxis === 'Y' ? y + half : y;

  // Travel to bead start at safe height
  cmds.push(...moveAbs({ x: startX, y: startY, z: zSafe, feed: feedXY }, axisMap));
  // Lower to work height
  cmds.push(...moveAbs({ z: zWork, feed: feedZ }, axisMap));
  // Valve ON
  cmds.push(valveOnCmd);
  // Brief pre-flow dwell so air pressure builds before sweeping
  if (preFlowMs > 0) cmds.push(...dwell(preFlowMs));
  // Sweep to bead end with valve open
  cmds.push(...moveAbs({ x: endX, y: endY, feed: feedBead }, axisMap));
  // Valve OFF
  cmds.push(valveOffCmd);
  // Retract to safe height
  cmds.push(...moveAbs({ z: zSafe, feed: feedZ }, axisMap));

  return cmds;
}
