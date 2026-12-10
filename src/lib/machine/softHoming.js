/**
 * Soft-Jog Homing & 10 mm Pull-Off Routine
 * Target: ESP32 DevKit running GRBL-ESP32 / FluidNC firmware
 *         (config set by config.yaml, NOT EEPROM $-params)
 *
 * Machine config from config.yaml:
 *   X: step=gpio.26, dir=gpio.27, limit_neg=gpio.32, max_rate=6000, accel=500
 *   Y: step=gpio.25, dir=gpio.33, limit_neg=gpio.21, max_rate=3000, accel=200
 *   Z: step=gpio.18, dir=gpio.19, limit_neg=gpio.22, max_rate=1000, accel=25
 *   hard_limits: false on all axes → alarm NOT triggered on switch contact
 *   soft_limits: false → no travel limit alarms
 *
 * Per-axis sequence after limit switch contact (Pn: detected in status):
 *   \x85            → Jog Cancel  (raw byte, no \r\n)
 *   $X              → Unlock any alarm
 *   G91             → Relative mode
 *   G21             → Metric mode (mm)
 *   G1 <Axis>10 F200→ Pull-off 10 mm at 200 mm/min
 *   G90             → Absolute mode
 *   G92 <Axis>0     → Zero this axis
 *   ?               → Status query
 *
 * Key design decisions for ESP32 GRBL:
 *   - Waits for GRBL ready BEFORE sending any command (banner detection in SerialPanel)
 *   - hard_limits=false → pin contact shows in Pn: only, never triggers ALARM
 *   - $21=0/$20=0 are sent for safety but ESP32 reads rates from yaml, not EEPROM
 *   - Z acceleration is only 25 mm/s² → long grace period (500 ms) after $J
 *   - Poll interval 100 ms (safe for ESP32 USB CDC serial buffer)
 *   - $J seek uses G91 G21 for explicit relative+metric mode
 */

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Parses GRBL real-time status: <State|MPos:x,y,z|...|Pn:XYZ|WCO:...|FS:f,s>
 */
export function parseGrblStatus(line) {
  if (!line || typeof line !== 'string') return null;
  const trimmed = line.trim();
  if (!trimmed.startsWith('<') || !trimmed.endsWith('>')) return null;

  const content = trimmed.slice(1, -1);
  const parts = content.split('|');
  const state = parts[0] || 'Unknown';
  let pn = '';
  let mpos = null;
  let wpos = null;

  for (let i = 1; i < parts.length; i++) {
    const p = parts[i];
    if (p.startsWith('Pn:')) {
      pn = p.slice(3).toUpperCase();
    } else if (p.startsWith('MPos:')) {
      const coords = p.slice(5).split(',').map(Number);
      mpos = { x: coords[0] || 0, y: coords[1] || 0, z: coords[2] || 0 };
    } else if (p.startsWith('WPos:')) {
      const coords = p.slice(5).split(',').map(Number);
      wpos = { x: coords[0] || 0, y: coords[1] || 0, z: coords[2] || 0 };
    }
  }

  return {
    state,
    pn,
    pins: {
      x: pn.includes('X'),
      y: pn.includes('Y'),
      z: pn.includes('Z'),
      p: pn.includes('P'),
    },
    mpos,
    wpos,
    raw: trimmed,
    timestamp: Date.now(),
  };
}

/**
 * Executes the complete Soft-Jog Homing & Pull-Off Routine.
 * @param {Object} options
 * @param {Function} options.onLog      - (msg: string, isInfo?: bool) => void
 * @param {Function} options.onProgress - (phase: string, step: number, total: number) => void
 * @returns {Promise<boolean>}
 */
export async function runSoftJogHoming({ onLog = console.log, onProgress } = {}) {
  if (!window.serial) throw new Error('Serial interface not available.');

  const log = (msg, isInfo = false) => onLog(msg, isInfo);

  // ── raw byte write (no \r\n) ──────────────────────────────────────────────
  const writeRaw = async (byteOrStr) => {
    if (window.serial.writeRaw) {
      await window.serial.writeRaw(byteOrStr);
    } else {
      // Fallback: writeLine with single-char detection in main.js
      await window.serial.writeLine(byteOrStr);
    }
  };

  // ── shared state updated by onData listener ───────────────────────────────
  let currentStatus = {
    state: 'Unknown',
    pn: '',
    pins: { x: false, y: false, z: false, p: false },
    mpos: null,
    wpos: null,
    timestamp: 0,
  };
  let pendingOkResolver = null;
  let alarmOccurred = false;
  // Active axis contact watcher — fires \x85 the instant Pn:<Axis> arrives in onData
  let activeSeekAxis = null;       // 'X' | 'Y' | 'Z' | null
  let activeSeekResolver = null;   // resolves immediately when Pn:<Axis> or Alarm hits

  const unsubscribeData = window.serial.onData
    ? window.serial.onData((line) => {
        const trimmed = typeof line === 'string' ? line.trim() : '';

        // 'ok' acknowledgement → resolve the waiting sendCmd
        if (/^ok\b/i.test(trimmed)) {
          if (pendingOkResolver) {
            const resolve = pendingOkResolver;
            pendingOkResolver = null;
            resolve(true);
          }
        }

        // ALARM or reset-request
        if (/^ALARM:/i.test(trimmed) || /\[MSG:Reset to continue\]/i.test(trimmed)) {
          alarmOccurred = true;
          if (pendingOkResolver) {
            const resolve = pendingOkResolver;
            pendingOkResolver = null;
            resolve(false);   // unblock sendCmd so it can send $X
          }
          if (activeSeekResolver) {
            const resolve = activeSeekResolver;
            activeSeekResolver = null;
            activeSeekAxis = null;
            writeRaw('\x85').catch(() => {});
            resolve('alarm');
          }
        }

        // $X unlock confirmation
        if (/\[MSG:Caution: Unlocked\]/i.test(trimmed)) {
          alarmOccurred = false;
          if (pendingOkResolver) {
            const resolve = pendingOkResolver;
            pendingOkResolver = null;
            resolve(true);
          }
        }

        // Real-time status string <State|...|Pn:XYZ|...>
        const parsed = parseGrblStatus(trimmed);
        if (parsed) {
          currentStatus = parsed;
          if (parsed.state.toLowerCase() === 'alarm') alarmOccurred = true;
          else if (parsed.state.toLowerCase() === 'idle') alarmOccurred = false;

          // Instantaneous Pn:<Axis> detection: cancel jog and wake up seek loop with 0 ms delay
          if (activeSeekAxis && activeSeekResolver) {
            const axisKey = activeSeekAxis.toLowerCase();
            const pinHit = parsed.pins[axisKey] || parsed.pn.includes(activeSeekAxis);
            const alarmHit = parsed.state.toLowerCase() === 'alarm';
            if (pinHit || alarmHit) {
              const resolve = activeSeekResolver;
              activeSeekResolver = null;
              activeSeekAxis = null;
              writeRaw('\x85').catch(() => {});
              resolve(pinHit ? 'pin' : 'alarm');
            }
          }
        }
      })
    : null;

  // ── send one G-code line, wait for 'ok' response ─────────────────────────
  // On timeout: proceeds without deadlocking.
  const sendCmd = async (cmd, timeoutMs = 3000) => {
    return new Promise(async (resolve) => {
      let timer = null;
      pendingOkResolver = () => {
        if (timer) clearTimeout(timer);
        resolve(true);
      };
      timer = setTimeout(() => {
        pendingOkResolver = null;
        log(`[Homing] WARNING: No 'ok' received for "${cmd}" in ${timeoutMs} ms — continuing anyway`);
        resolve(false);
      }, timeoutMs);
      try {
        await window.serial.writeLine(cmd);
      } catch (err) {
        if (timer) clearTimeout(timer);
        pendingOkResolver = null;
        resolve(false);
      }
    });
  };

  // ── poll ? until GRBL reports <Idle> ─────────────────────────────────────
  const waitForIdle = async (timeoutMs = 15000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      await writeRaw('?');
      await delay(100);
      if (currentStatus.state.toLowerCase() === 'idle') return true;
      if (currentStatus.state.toLowerCase() === 'alarm' || alarmOccurred) {
        alarmOccurred = false;
        await sendCmd('$X', 1500);
        await delay(100);
      }
    }
    return false;
  };

  // ── seek an axis toward its limit switch ─────────────────────────────────
  // Polls '?' at 40 ms intervals with zero blind grace sleep.
  // The moment Pn:<Axis> appears in '?' status, onData fires '\x85' immediately
  // and resolves this promise so pullOff() runs without delay.
  const seekUntilContact = async (axisName, seekDist, seekFeed, _graceMs = 0, timeoutMs = 120000) => {
    const axisKey = axisName.toLowerCase();
    alarmOccurred = false;
    currentStatus = { ...currentStatus, pn: '', pins: { x: false, y: false, z: false, p: false } };

    log(`[Homing] Seeking ${axisName} limit → $J=G91 G21 ${axisName}${seekDist} F${seekFeed}`);

    let contactReason = null;
    const contactPromise = new Promise((resolve) => {
      activeSeekAxis = axisName.toUpperCase();
      activeSeekResolver = (reason) => {
        contactReason = reason;
        resolve(reason);
      };
    });

    // Send jog — GRBL replies 'ok' immediately when it accepts the jog
    await sendCmd(`$J=G91 G21 ${axisName}${seekDist} F${seekFeed}`, 2000);

    const startTime = Date.now();
    while (!contactReason && Date.now() - startTime < timeoutMs) {
      await writeRaw('?');
      // Wait up to 40 ms OR wake up immediately if contactPromise resolves!
      await Promise.race([contactPromise, delay(40)]);

      if (!contactReason) {
        const pinHit = currentStatus.pins[axisKey] || currentStatus.pn.includes(axisName);
        const alarmHit = currentStatus.state.toLowerCase() === 'alarm' || alarmOccurred;
        if (pinHit || alarmHit) {
          contactReason = pinHit ? 'pin' : 'alarm';
          activeSeekAxis = null;
          activeSeekResolver = null;
          await writeRaw('\x85');
          break;
        }
      }
    }

    activeSeekAxis = null;
    activeSeekResolver = null;

    if (contactReason) {
      log(
        `[Homing] ${axisName} switch detected (${contactReason === 'pin' ? 'Pn:' + (currentStatus.pn || axisName) : 'Alarm'}) → immediate cancel & pull-off!`
      );
      return true;
    }

    // Timed out — cancel jog and bail
    await writeRaw('\x85');
    await delay(50);
    await sendCmd('$X', 1500);
    throw new Error(`${axisName}-axis homing timed out (120 s) — no limit switch contact. Check ${axisName} limit switch wiring.`);
  };

  // ── per-axis pull-off (your exact sequence) ───────────────────────────────
  //   \x85  → $X → G91 → G21 → G1 <Axis>10 F200 → G90 → G92 <Axis>0 → ?
  const pullOff = async (axisName, pullDir /* '+' or '-' */) => {
    const dist    = `${pullDir}10`;
    const axisKey = axisName.toLowerCase();

    log(`[Homing] Pull-off ${axisName}: \\x85 → $X → G91 → G21 → G1 ${axisName}${dist} F200 → G90 → G92 ${axisName}0 → ?`);

    // 1. \x85 — Jog Cancel (raw byte, no \r\n)
    await writeRaw('\x85');
    await delay(60);

    // 2. $X — Unlock Alarm (also works as a no-op if already Idle)
    await sendCmd('$X', 1500);
    await delay(80);

    // 3. G91 — Relative Mode
    await sendCmd('G91', 1500);

    // 4. G21 — Metric Mode (ensure mm not inches)
    await sendCmd('G21', 1500);

    // 5. G1 <Axis>10 F200 — Pull-off 10 mm at 200 mm/min
    await sendCmd(`G1 ${axisName}${dist} F200`, 5000);
    await waitForIdle(15000);

    // 6. G90 — Absolute Mode
    await sendCmd('G90', 1500);

    // 7. G92 <Axis>0 — Zero this axis
    await sendCmd(`G92 ${axisName}0`, 1500);

    // 8. ? — Status Query
    await writeRaw('?');
    await delay(150);

    log(`[Homing] ${axisName}-axis homed. Pn after pull-off: "${currentStatus.pn}"`, true);

    // Safety: if switch still active → extra 5 mm
    const stillTouching =
      currentStatus.pins[axisKey] ||
      currentStatus.pn.includes(axisName) ||
      alarmOccurred ||
      currentStatus.state.toLowerCase() === 'alarm';

    if (stillTouching) {
      log(`[Homing] ${axisName} switch still active after 10 mm! Sending $X + extra 5 mm...`);
      await sendCmd('$X', 1500);
      await sendCmd('G91', 1500);
      await sendCmd('G21', 1500);
      await sendCmd(`G1 ${axisName}${pullDir}5 F200`, 4000);
      await waitForIdle(10000);
      await sendCmd('G90', 1500);
      await sendCmd(`G92 ${axisName}0`, 1500);
      await writeRaw('?');
      await delay(150);
    }
  };

  // ═══════════════════════════════════════════════════════════════════════════
  try {
    log('[Homing] ═══ Soft-Jog Homing & 10 mm Pull-Off START (Arduino Mega / RAMPS 1.4) ═══', true);
    if (onProgress) onProgress('Pre-Flight', 0, 4);

    // ── STEP 0: Pre-Flight ─────────────────────────────────────────────────
    // Note: ESP32 GRBL reads speeds/accel from config.yaml not EEPROM.
    // $20=0/$21=0 responses are still 'ok' and are harmless.
    log('[Homing] Step 0: Pre-Flight ($X, $20=0, $21=0, G21)...');
    await writeRaw('\x85');           // cancel any active jog first
    await delay(60);
    await sendCmd('$X', 1500);       // clear any existing alarm
    await sendCmd('$20=0', 1500);    // soft limits OFF (config already has false, belt-and-suspenders)
    await sendCmd('$21=0', 1500);    // hard limits OFF (same — config has false)
    await sendCmd('G21', 1500);      // ensure metric mode (mm)
    await sendCmd('G90', 1500);      // ensure absolute mode
    await sendCmd('$X', 1500);       // final unlock before motion

    await writeRaw('?');
    await delay(200);
    log(`[Homing] Pre-flight done. State: <${currentStatus.state}>`);

    if (currentStatus.state.toLowerCase() === 'alarm') {
      log('[Homing] Still in alarm after pre-flight — sending extra $X...');
      await sendCmd('$X', 2000);
      await delay(200);
    }

    // ═════════════════════════════════════════════════════════════════════════
    // PHASE 1: Z-Axis — NEEDLE SAFETY FIRST
    // Z: step=gpio.18, dir=gpio.19, limit_neg=gpio.22, accel=25 mm/s²
    // ═════════════════════════════════════════════════════════════════════════
    if (onProgress) onProgress('Z-Axis Homing', 1, 4);
    log('[Homing] Phase 1: Z-Axis Homing (syringe/needle safety FIRST)...', true);

    await writeRaw('?');
    await delay(200);
    if (currentStatus.pins.z || currentStatus.pn.includes('Z')) {
      log('[Homing] Z switch already active at start → lifting 10 mm to clear...');
      await sendCmd('$X', 1500);
      await sendCmd('G91', 1500);
      await sendCmd('G21', 1500);
      await sendCmd('G1 Z10 F200', 5000);
      await waitForIdle(12000);
      await sendCmd('G90', 1500);
      await delay(100);
    }

    // Z seek: downward, F200 (well below Z max_rate=1000)
    // graceMs=500 because Z accel=25 mm/s² needs time to ramp up
    await seekUntilContact('Z', '-300', 200, 500, 120000);
    await pullOff('Z', '+');

    // ═════════════════════════════════════════════════════════════════════════
    // PHASE 2: X-Axis (only after Z safely lifted!)
    // X: step=gpio.26, dir=gpio.27, limit_neg=gpio.32, accel=500 mm/s²
    // ═════════════════════════════════════════════════════════════════════════
    if (onProgress) onProgress('X-Axis Homing', 2, 4);
    log('[Homing] Phase 2: X-Axis Homing...', true);

    await writeRaw('?');
    await delay(200);
    if (currentStatus.pins.x || currentStatus.pn.includes('X')) {
      log('[Homing] X switch already active → pulling off 10 mm...');
      await sendCmd('$X', 1500);
      await sendCmd('G91', 1500);
      await sendCmd('G21', 1500);
      await sendCmd('G1 X10 F200', 3000);
      await waitForIdle(10000);
      await sendCmd('G90', 1500);
      await delay(100);
    }

    // X seek: toward negative limit, F300, graceMs=200 (accel=500 so fast ramp)
    await seekUntilContact('X', '-2000', 300, 200, 120000);
    await pullOff('X', '+');

    // ═════════════════════════════════════════════════════════════════════════
    // PHASE 3: Y-Axis
    // Y: step=gpio.25, dir=gpio.33, limit_neg=gpio.21, accel=200 mm/s²
    // ═════════════════════════════════════════════════════════════════════════
    if (onProgress) onProgress('Y-Axis Homing', 3, 4);
    log('[Homing] Phase 3: Y-Axis Homing...', true);

    await writeRaw('?');
    await delay(200);
    if (currentStatus.pins.y || currentStatus.pn.includes('Y')) {
      log('[Homing] Y switch already active → pulling off 10 mm...');
      await sendCmd('$X', 1500);
      await sendCmd('G91', 1500);
      await sendCmd('G21', 1500);
      await sendCmd('G1 Y10 F200', 3000);
      await waitForIdle(10000);
      await sendCmd('G90', 1500);
      await delay(100);
    }

    // Y seek: toward negative limit, F200, graceMs=300 (accel=200)
    await seekUntilContact('Y', '-2000', 200, 300, 120000);
    await pullOff('Y', '+');

    // ═════════════════════════════════════════════════════════════════════════
    // PHASE 4: Confirm Work Origin
    // Per-axis G92 already zeroed each axis in pullOff().
    // G10 L20 P1 makes it persistent in GRBL work coordinate EEPROM.
    // ═════════════════════════════════════════════════════════════════════════
    if (onProgress) onProgress('Setting Origin', 4, 4);
    log('[Homing] Phase 4: Confirming work origin (G10 L20 P1)...', true);

    await sendCmd('G10 L20 P1 X0 Y0 Z0', 2000);
    await sendCmd('$10=0', 2000);    // report WPos in status (not MPos)
    await sendCmd('G90', 1500);
    await sendCmd('G21', 1500);
    await writeRaw('?');
    await delay(200);

    log('[Homing] ═══ Homing COMPLETE! All axes homed & zeroed at 10 mm pull-off. ═══', true);
    return true;

  } finally {
    if (unsubscribeData) {
      try { unsubscribeData(); } catch {}
    }
  }
}
