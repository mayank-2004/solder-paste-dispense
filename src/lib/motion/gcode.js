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
  zSafe = 2,
  feedXY = 6000,
  feedZ = 800,
  dwellMs = 0,
  valveOnCmd = 'M3 S255', // RAMPS 1.4 GRBL: Servo D4 HIGH → 983A valve OPEN
  valveOffCmd = 'M5',     // RAMPS 1.4 GRBL: Servo D4 LOW  → 983A valve CLOSE
  axisMap = defaultAxisMap
}) {
  const cmds = [];
  const zHop = zWork + 1.5; // Low 1.5mm clearance hop between bare-PCB pads (fast!)
  // Move to location at low hop height
  cmds.push(...moveAbs({ x, y, z: zHop, feed: feedXY }, axisMap));

  // Move down to work height
  cmds.push(...moveAbs({ z: zWork, feed: feedZ }, axisMap));

  // Valve ON
  cmds.push(valveOnCmd);

  // Dwell
  if (dwellMs > 0) cmds.push(...dwell(dwellMs));

  // Valve OFF
  cmds.push(valveOffCmd);

  // Retract only 1.5mm above dispense height (not full 10mm) before next pad
  cmds.push(...moveAbs({ z: zHop, feed: feedZ }, axisMap));

  return cmds;
}

/**
 * Dispense solder paste across a large pad using a serpentine grid of discrete dots
 * sized to the pad area and active nozzle diameter.
 *
 * @param {string} beadAxis - 'X' or 'Y' — the longer axis of the pad
 * @param {number} beadLength - full pad length along beadAxis (mm)
 * @param {number} beadWidth - full pad width perpendicular to beadAxis (mm)
 * @param {number} nozzleDia - active nozzle inner diameter (mm), controls dot spacing & edge margin
 * @param {number} dwellMs - valve-ON duration per dot (ms)
 */
export function dispenseBead({
  x, y,
  beadLength,
  beadWidth = 0,
  beadAxis = 'Y',
  nozzleDia = 0.4,
  dwellMs = 200,
  zWork = 0.5,
  zSafe = 2,
  feedXY = 6000,
  feedZ = 800,
  valveOnCmd = 'M3 S255', // RAMPS 1.4 GRBL: Servo D4 HIGH → 983A valve OPEN
  valveOffCmd = 'M5',     // RAMPS 1.4 GRBL: Servo D4 LOW  → 983A valve CLOSE
  axisMap = defaultAxisMap
}) {
  const cmds = [];
  const nd = Math.max(0.1, Number(nozzleDia) || 0.4);
  const dotDwell = Math.max(0, Number(dwellMs) || 200);
  const zHop = zWork + 1.5; // Low 1.5mm hop between dots & pads (bare PCB, fast!)

  // Keep dots slightly inside the pad boundary so paste doesn't spill off edges
  const endMargin = Math.min(nd * 0.5, beadLength * 0.15);
  const halfLen = Math.max(0.1, (beadLength / 2) - endMargin);
  const usableLen = halfLen * 2;
  const usableWidth = Math.max(0, beadWidth - nd);

  // Dot center-to-center spacing scaled to nozzle diameter (accounts for paste spread)
  const dotSpacing = Math.max(0.3, nd * 1.4);

  const cols = beadWidth > nd ? Math.max(1, Math.floor(usableWidth / dotSpacing) + 1) : 1;
  const rows = usableLen > dotSpacing ? Math.max(1, Math.floor(usableLen / dotSpacing) + 1) : 1;

  const crossOffsets = [];
  if (cols === 1) {
    crossOffsets.push(0);
  } else {
    const stepC = usableWidth / (cols - 1);
    const startC = -usableWidth / 2;
    for (let c = 0; c < cols; c++) crossOffsets.push(startC + c * stepC);
  }

  const alongOffsets = [];
  if (rows === 1) {
    alongOffsets.push(0);
  } else {
    const stepR = usableLen / (rows - 1);
    const startR = -halfLen;
    for (let r = 0; r < rows; r++) alongOffsets.push(startR + r * stepR);
  }

  const ptFor = (along, cross) => beadAxis === 'X'
    ? { x: x + along, y: y + cross }
    : { x: x + cross, y: y + along };

  let isFirst = true;
  for (let c = 0; c < crossOffsets.length; c++) {
    const cross = crossOffsets[c];
    const forward = c % 2 === 0; // serpentine order minimizes travel
    const rList = forward ? alongOffsets : [...alongOffsets].reverse();

    for (let r = 0; r < rList.length; r++) {
      const pt = ptFor(rList[r], cross);
      if (isFirst) {
        cmds.push(...moveAbs({ x: pt.x, y: pt.y, z: zHop, feed: feedXY }, axisMap));
        isFirst = false;
      } else {
        cmds.push(...moveAbs({ z: zHop, feed: feedZ }, axisMap));
        cmds.push(...moveAbs({ x: pt.x, y: pt.y, feed: feedXY }, axisMap));
      }
      cmds.push(...moveAbs({ z: zWork, feed: feedZ }, axisMap));
      cmds.push(valveOnCmd);
      if (dotDwell > 0) cmds.push(...dwell(dotDwell));
      cmds.push(valveOffCmd);
    }
  }

  // Retract only 1.5mm above dispense height after last dot
  cmds.push(...moveAbs({ z: zHop, feed: feedZ }, axisMap));

  return cmds;
}
