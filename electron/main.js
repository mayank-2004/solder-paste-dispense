const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const isDev = !app.isPackaged;
const { SerialPort, ReadlineParser } = require('serialport');

let win;
let serial = { port: null, parser: null };
let intentionalClose = false;   // flag to distinguish programmatic close from cable pull
let lastConnectedPath = null;   // path of the most recently opened port
let lastConnectedBaud = 115200; // baud rate used when last opened
let portWatcherTimer = null;    // setInterval handle for reappearance polling
let keepAliveTimer = null;      // setInterval handle for USB keepalive pings

async function sendHaltCommands(port, forceEmergency = false) {
  if (!port || !port.isOpen) return;
  return new Promise((resolve) => {
    // \x85 = GRBL real-time Jog Cancel, ! = Feed Hold, \x18 = Soft Reset
    // These are GRBL-only real-time bytes — no Marlin M-codes which cause error:20 on GRBL-ESP32
    const payload = '\x85!\x18';
    port.write(Buffer.from(payload, 'latin1'), () => {
      port.drain(() => {
        setTimeout(resolve, 50);
      });
    });
  });
}

function stopKeepAlive() {
  if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
}

function startKeepAlive() {
  stopKeepAlive();
  // Keepalive disabled for GRBL controllers to prevent newline '\n' from aborting active $J jogs
}

function stopPortWatcher() {
  if (portWatcherTimer) { clearInterval(portWatcherTimer); portWatcherTimer = null; }
}

function startPortWatcher() {
  stopPortWatcher();
  portWatcherTimer = setInterval(async () => {
    if (!lastConnectedPath) { stopPortWatcher(); return; }
    try {
      const ports = await SerialPort.list();
      if (ports.some(p => p.path === lastConnectedPath)) {
        stopPortWatcher();
        if (win && !win.isDestroyed()) {
          win.webContents.send('serial:port-appeared', { path: lastConnectedPath, baudRate: lastConnectedBaud });
        }
      }
    } catch { /* ignore list errors during polling */ }
  }, 2000);
}

// -------- Python Vision Server --------
let visionProc = null;
let visionStopping = false;
let visionRestartCount = 0;
const VISION_MAX_RESTARTS = 3;
const VISION_MIN_UPTIME_MS = 5000; // treat exits within 5 s as crash (not normal shutdown)

function getVisionServerPath() {
  if (isDev) return path.join(__dirname, '..', 'python-vision', 'server.py');
  return path.join(process.resourcesPath, 'python-vision', 'server.py');
}

function startVisionServer() {
  if (visionStopping) return;
  const serverScript = getVisionServerPath();
  if (!fs.existsSync(serverScript)) {
    console.warn('[vision] server.py not found at', serverScript, '— skipping auto-start');
    return;
  }

  const pythonExe = process.platform === 'win32' ? 'python' : 'python3';
  console.log(`[vision] Spawning ${pythonExe} ${serverScript} (attempt ${visionRestartCount + 1})`);
  const startedAt = Date.now();

  visionProc = spawn(pythonExe, [serverScript], {
    cwd: path.dirname(serverScript),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  visionProc.stdout.on('data', d => process.stdout.write(`[vision] ${d}`));
  visionProc.stderr.on('data', d => process.stderr.write(`[vision] ${d}`));

  visionProc.on('error', err => {
    console.error('[vision] Failed to start:', err.message,
      err.code === 'ENOENT' ? '(Python not found in PATH — install Python and required packages)' : '');
    visionProc = null;
  });

  visionProc.on('exit', (code, signal) => {
    if (visionStopping) return;
    const uptime = Date.now() - startedAt;
    console.log(`[vision] Exited — code=${code} signal=${signal} uptime=${uptime}ms`);
    visionProc = null;

    const isCrash = uptime < VISION_MIN_UPTIME_MS;
    if (isCrash) {
      visionRestartCount++;
      if (visionRestartCount > VISION_MAX_RESTARTS) {
        console.error(`[vision] Crashed ${visionRestartCount} times — giving up. Fix Python dependencies and restart the app.`);
        return;
      }
    } else {
      visionRestartCount = 0; // reset counter after a healthy run
    }

    console.log('[vision] Restarting in 3 s…');
    setTimeout(startVisionServer, 3000);
  });
}

function stopVisionServer() {
  visionStopping = true;
  if (visionProc) {
    visionProc.kill();
    visionProc = null;
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1024,
    height: 600,
    minWidth: 800,
    minHeight: 480,
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  win.setMenuBarVisibility(false);
  win.maximize();

  if (isDev) {
    win.loadURL('http://localhost:5173');
    if (process.env.DEVTOOLS === '1') {
      win.webContents.openDevTools({ mode: 'detach' });
    }
  } else {
    win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }

  // Handle window close cleanly by stopping the machine immediately
  win.on('close', async (e) => {
    if (serial.port?.isOpen) {
      e.preventDefault(); // Stop window from closing immediately
      stopKeepAlive();
      stopPortWatcher();
      intentionalClose = true;
      try {
        await sendHaltCommands(serial.port, true);
        await new Promise(resolve => serial.port.close(resolve));
      } catch (err) {
        console.error('Error halting machine on close:', err);
      } finally {
        serial.port = null;
        serial.parser = null;
        win.destroy(); // Now close the window
      }
    }
  });

  // Handle page refresh/reload by halting the machine
  win.webContents.on('did-start-navigation', async (event, url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace && serial.port?.isOpen) {
      console.log('Page navigating/reloading. Halting machine...');
      stopKeepAlive();
      stopPortWatcher();
      try {
        await sendHaltCommands(serial.port, true);
        await new Promise(resolve => serial.port.close(resolve));
      } catch (err) {
        console.error('Error halting machine on reload:', err);
      } finally {
        serial.port = null;
        serial.parser = null;
      }
    }
  });
}

app.whenReady().then(() => {
  // In dev, `npm run dev` starts Python via concurrently — don't spawn a second instance.
  // In production (packaged), Electron is the sole entry point so we own the server lifecycle.
  if (!isDev) startVisionServer();
  createWindow();
});
app.on('will-quit', stopVisionServer);
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });

// -------- Serial IPC --------
ipcMain.handle('serial:list', async () => {
  try {
    const ports = await SerialPort.list();
    const norm = ports
      .map(p => ({
        path: p.path,
        manufacturer: p.manufacturer || '',
        serialNumber: p.serialNumber || '',
        productId: p.productId || '',
        vendorId: p.vendorId || '',
        friendly: [p.path, p.manufacturer, p.serialNumber].filter(Boolean).join(' — '),
      }))
    // .filter(p => p.path); // only keep valid entries
    return norm;
  } catch (e) {
    console.error('serial:list failed', e);
    return [];
  }
});

ipcMain.handle('serial:open', async (e, { path: portPath, baudRate = 115200 }) => {
  if (!portPath || typeof portPath !== 'string') {
    throw new Error('No serial "path" provided. Pick a port before connecting.');
  }
  stopPortWatcher(); // stop watching — we're actively connecting now
  lastConnectedPath = portPath;
  lastConnectedBaud = baudRate;
  // close previous if open
  if (serial.port?.isOpen) {
    await new Promise(r => serial.port.close(() => r()));
  }
  await new Promise((resolve, reject) => {
    // HACK FOR ARDUINO MEGA CLONE BOOTLOADER BUG:
    // If the target is 250000, the STK500v2 bootloader (running at 115200) receives garbage
    // and freezes for 5-6 minutes. To fix this, we open at 115200 baud so the bootloader
    // cleanly times out and exits in ~2 seconds. Then we dynamically update the baud rate 
    // to 250000 without toggling DTR, so the board doesn't reset again!
    const isMegaBypass = Number(baudRate) === 250000;
    const initialBaud = isMegaBypass ? 115200 : Number(baudRate);

    const port = new SerialPort({ path: portPath, baudRate: initialBaud }, (err) => {
      if (err) return reject(err);

      const setupPort = () => {
        serial.port = port;
        serial.parser = port.pipe(new ReadlineParser({ delimiter: '\n' }));
        serial.parser.on('data', (line) => {
          if (win && !win.isDestroyed()) win.webContents.send('serial:data', line.toString());
        });
        // Native disconnect detection: fires immediately when USB cable is pulled
        port.on('close', () => {
          stopKeepAlive();
          if (!intentionalClose && serial.port) {
            serial.port = null;
            serial.parser = null;
            if (win && !win.isDestroyed()) win.webContents.send('serial:disconnected');
            startPortWatcher(); // begin polling for port to reappear
          }
        });
        startKeepAlive();
        resolve();
      };

      if (isMegaBypass) {
        // Wait 3.5 seconds for the bootloader to cleanly exit at 115200 baud
        setTimeout(() => {
          port.update({ baudRate: 250000 }, (updateErr) => {
            if (updateErr) return reject(updateErr);
            setupPort();
          });
        }, 3500);
      } else {
        setupPort();
      }
    });
  });
  return true;
});

ipcMain.handle('serial:close', async () => {
  if (!serial.port) return true;
  stopPortWatcher(); // operator disconnected intentionally — don't auto-reconnect
  stopKeepAlive();
  intentionalClose = true;

  try {
    await sendHaltCommands(serial.port, true);
  } catch (err) {
    console.error('Error sending halt commands on close:', err);
  }

  await new Promise((resolve) => {
    serial.port.close(() => {
      serial.port = null;
      serial.parser = null;
      intentionalClose = false;
      resolve();
    });
  });
  return true;
});

ipcMain.handle('serial:halt', async () => {
  if (serial.port?.isOpen) {
    await sendHaltCommands(serial.port, false);
  }
  return true;
});

ipcMain.handle('serial:writeRaw', async (e, data) => {
  if (!serial.port) throw new Error('Not connected');
  return new Promise((resolve, reject) => {
    let buf;
    if (Buffer.isBuffer(data)) {
      buf = data;
    } else if (typeof data === 'number') {
      buf = Buffer.from([data]);
    } else if (typeof data === 'string') {
      buf = Buffer.from(data, 'latin1');
    } else {
      buf = Buffer.from(data);
    }
    serial.port.write(buf, (err) => {
      if (err) reject(err); else resolve(true);
    });
  });
});

ipcMain.handle('serial:writeLine', async (e, line) => {
  if (!serial.port) throw new Error('Not connected');
  const str = String(line);
  const trimmed = str.trim();
  // Real-time GRBL commands sent without newline:
  // '?' (0x3F), '\x85' (0x85 Jog Cancel), '\x18' (0x18 Soft Reset), '!' (Feed Hold), '~' (Cycle Start), '\x90'..'\x94'
  if (trimmed === '?' || trimmed === '\x85' || trimmed === '\x18' || trimmed === '!' || trimmed === '~' || (str.length === 1 && str.charCodeAt(0) >= 0x80)) {
    return new Promise((resolve, reject) => {
      serial.port.write(Buffer.from(trimmed || str, 'latin1'), (err) => {
        if (err) reject(err); else resolve(true);
      });
    });
  }
  const sanitized = str.trim();
  return new Promise((resolve, reject) => {
    const payload = sanitized + '\r\n';
    serial.port.write(payload, (err) => {
      if (err) reject(err); else resolve(true);
    });
  });
});

ipcMain.handle('serial:sendGcode', async (e, text) => {
  if (!serial.port) throw new Error('Not connected');
  const lines = String(text).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  for (const ln of lines) {
    const sanitized = ln.replace(/[^A-Za-z0-9\s\-\.]/g, '').substring(0, 200);
    if (sanitized && (sanitized.match(/^[GM]\d+/) || sanitized.startsWith(';'))) {
      await new Promise((resolve, reject) => {
        serial.port.write(sanitized + '\r\n', (err) => err ? reject(err) : resolve(true));
      });
      await new Promise(r => setTimeout(r, 2));
    }
  }
  return true;
});

ipcMain.handle('serial:writeMany', async (e, { lines = [], delayMs = 3 }) => {
  if (!serial.port) throw new Error('Not connected');
  for (const ln of lines) {
    await new Promise((resolve, reject) => {
      serial.port.write(String(ln).trim() + '\r\n', (err) => err ? reject(err) : resolve(true));
    });
    if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
  }
  return true;
});

// -------- Settings IPC --------
const SETTINGS_FILE = path.join(app.getPath('userData'), 'settings.json');

ipcMain.handle('fs:saveSettings', async (e, data) => {
  try {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(data, null, 2), 'utf8');
    return { ok: true };
  } catch (err) {
    console.error('fs:saveSettings failed', err);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('fs:loadSettings', async () => {
  try {
    if (!fs.existsSync(SETTINGS_FILE)) return { ok: true, data: null };
    const raw = fs.readFileSync(SETTINGS_FILE, 'utf8');
    return { ok: true, data: JSON.parse(raw) };
  } catch (err) {
    console.error('fs:loadSettings failed', err);
    return { ok: false, data: null };
  }
});

// -------- Job Log IPC --------
ipcMain.handle('fs:saveJobLog', async (e, { filename, content }) => {
  try {
    const logsDir = path.join(app.getPath('documents'), 'SolderPasteJobLogs');
    if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });
    const filePath = path.join(logsDir, filename);
    fs.writeFileSync(filePath, content, 'utf8');
    return { ok: true, path: filePath };
  } catch (err) {
    console.error('fs:saveJobLog failed', err);
    return { ok: false, error: err.message };
  }
});

// ── Network / OS Management ───────────────────────────────────────────────────
// Uses child_process.exec to call standard Linux CLI tools (nmcli, bluetoothctl).
// On Windows all handlers return { ok: false, error: 'not supported on Windows' }
// so the app continues to work on Windows dev machines without crashing.
const { exec } = require('child_process');
const os       = require('os');

function runCmd(cmd) {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      return resolve({ ok: false, error: 'not supported on Windows' });
    }
    exec(cmd, { timeout: 10000 }, (err, stdout, stderr) => {
      if (err) resolve({ ok: false, error: stderr || err.message, stdout });
      else     resolve({ ok: true, stdout: stdout.trim() });
    });
  });
}

// --- Wi-Fi (nmcli) ---

// Returns list of visible Wi-Fi networks: [{ ssid, signal, security, active }]
  // -------- Job History Database IPC --------
  const DB_FILE = path.join(app.getPath('userData'), 'jobHistory.json');

  ipcMain.handle('db:getHistory', async () => {
    try {
      if (!fs.existsSync(DB_FILE)) return { ok: true, data: [] };
      const content = fs.readFileSync(DB_FILE, 'utf8');
      return { ok: true, data: JSON.parse(content) };
    } catch (err) {
      console.error('db:getHistory failed', err);
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('db:saveJob', async (e, jobData) => {
    try {
      let history = [];
      if (fs.existsSync(DB_FILE)) {
        history = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      }
      
      const newRecord = {
        id: Date.now().toString(),
        timestamp: new Date().toISOString(),
        ...jobData
      };
      
      history.push(newRecord);
      
      if (history.length > 1000) {
        history = history.slice(history.length - 1000);
      }

      fs.writeFileSync(DB_FILE, JSON.stringify(history, null, 2), 'utf8');
      return { ok: true, record: newRecord };
    } catch (err) {
      console.error('db:saveJob failed', err);
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('db:clearHistory', async () => {
    try {
      if (fs.existsSync(DB_FILE)) fs.unlinkSync(DB_FILE);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

ipcMain.handle('network:scanWifi', async () => {
  const r = await runCmd('nmcli -t -f SSID,SIGNAL,SECURITY,ACTIVE device wifi list');
  if (!r.ok) return r;
  const networks = r.stdout
    .split('\n')
    .map(line => {
      const [ssid, signal, security, active] = line.split(':');
      return ssid ? { ssid, signal: parseInt(signal) || 0, security: security || '', active: active === 'yes' } : null;
    })
    .filter(Boolean)
    .filter((n, i, arr) => arr.findIndex(x => x.ssid === n.ssid) === i); // deduplicate
  return { ok: true, networks };
});

// Connects to a given SSID with optional password
ipcMain.handle('network:connectWifi', async (_e, { ssid, password }) => {
  if (!ssid) return { ok: false, error: 'No SSID provided' };
  const cmd = password
    ? `nmcli device wifi connect "${ssid}" password "${password}"`
    : `nmcli device wifi connect "${ssid}"`;
  return runCmd(cmd);
});

// Disconnects the active Wi-Fi connection
ipcMain.handle('network:disconnectWifi', async () => {
  return runCmd('nmcli device disconnect wlan0');
});

// Returns current Wi-Fi connection info: { connected, ssid, ip }
ipcMain.handle('network:getWifiStatus', async () => {
  const r = await runCmd('nmcli -t -f ACTIVE,SSID,IP4.ADDRESS device show wlan0');
  if (!r.ok) {
    // Fallback: try to get IP via os.networkInterfaces
    const ip = getLocalIpAddress();
    return { ok: true, connected: !!ip, ssid: '', ip };
  }
  const lines  = r.stdout.split('\n');
  const find   = (key) => (lines.find(l => l.startsWith(key)) || '').split(':').slice(1).join(':').trim();
  const active = find('GENERAL.CONNECTION') !== '--' && find('GENERAL.CONNECTION') !== '';
  const ssid   = find('GENERAL.CONNECTION');
  const ip     = (find('IP4.ADDRESS[1]') || '').split('/')[0];
  return { ok: true, connected: active, ssid, ip };
});

// --- Local IP (cross-platform fallback) ---
function getLocalIpAddress() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return null;
}

ipcMain.handle('network:getLocalIp', async () => {
  // Try nmcli first on Linux for the wlan0 interface
  if (process.platform !== 'win32') {
    const r = await runCmd("nmcli -t -f IP4.ADDRESS dev show wlan0");
    if (r.ok && r.stdout) {
      const ip = r.stdout.split('\n')
        .map(l => l.split(':').slice(1).join(':').trim().split('/')[0])
        .find(s => s && s !== '--');
      if (ip) return { ok: true, ip };
    }
  }
  const ip = getLocalIpAddress();
  return ip ? { ok: true, ip } : { ok: false, error: 'No active network interface found' };
});

// --- Bluetooth (bluetoothctl) ---

// Starts a 6-second scan and returns discovered devices: [{ mac, name, paired }]
ipcMain.handle('network:scanBluetooth', async () => {
  // Start scan for 6 s then list devices
  await runCmd('bluetoothctl --timeout 6 scan on');
  const r = await runCmd('bluetoothctl devices');
  if (!r.ok) return r;
  const devices = r.stdout
    .split('\n')
    .map(line => {
      const m = line.match(/^Device ([0-9A-F:]{17}) (.+)$/i);
      return m ? { mac: m[1], name: m[2].trim(), paired: false } : null;
    })
    .filter(Boolean);
  // Check which ones are paired
  const pairedR = await runCmd('bluetoothctl paired-devices');
  if (pairedR.ok) {
    const pairedMacs = new Set(pairedR.stdout.split('\n').map(l => { const m = l.match(/([0-9A-F:]{17})/i); return m ? m[1] : null; }).filter(Boolean));
    devices.forEach(d => { d.paired = pairedMacs.has(d.mac); });
  }
  return { ok: true, devices };
});

// Pairs and connects to a Bluetooth device by MAC address
ipcMain.handle('network:connectBluetooth', async (_e, { mac }) => {
  if (!mac) return { ok: false, error: 'No MAC address provided' };
  const pair    = await runCmd(`bluetoothctl pair ${mac}`);
  const connect = await runCmd(`bluetoothctl connect ${mac}`);
  return connect.ok ? connect : pair;
});

// Returns already-paired Bluetooth devices
ipcMain.handle('network:getPairedDevices', async () => {
  const r = await runCmd('bluetoothctl paired-devices');
  if (!r.ok) return r;
  const devices = r.stdout.split('\n')
    .map(line => { const m = line.match(/^Device ([0-9A-F:]{17}) (.+)$/i); return m ? { mac: m[1], name: m[2].trim(), paired: true } : null; })
    .filter(Boolean);
  return { ok: true, devices };
});

// ── Fleet HTTP Server ─────────────────────────────────────────────────────────
// Serves the compiled React app and forwards serial data to remote browsers.
// Port 8080. Only active in packaged production builds (not during npm run dev).
const FLEET_PORT = 8080;

function startFleetServer() {
  const httpMod = require('http');
  const pathMod = require('path');
  const fsMod   = require('fs');
  const distDir = pathMod.join(__dirname, '..', 'dist');

  const mimeTypes = {
    '.html': 'text/html', '.js': 'application/javascript',
    '.css': 'text/css',   '.svg': 'image/svg+xml',
    '.png': 'image/png',  '.ico': 'image/x-icon',
    '.wasm': 'application/wasm',
  };

  // Lightweight WebSocket upgrade handler (no external deps)
  const wsClients = new Set();

  function wsHandshake(req, socket, head) {
    const key  = req.headers['sec-websocket-key'];
    const hash = require('crypto').createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket', 'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${hash}`, '', ''
    ].join('\r\n'));

    wsClients.add(socket);
    socket.on('close', () => wsClients.delete(socket));
    socket.on('error', () => wsClients.delete(socket));

    // Forward incoming WS frames to the serial port
    socket.on('data', (buf) => {
      try {
        const opcode = buf[0] & 0x0f;
        if (opcode !== 1) return; // only text frames
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) { len = buf.readUInt16BE(2); offset = 4; }
        const mask = masked ? buf.slice(offset, offset + 4) : null;
        if (masked) offset += 4;
        const payload = buf.slice(offset, offset + len);
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
        const text = payload.toString('utf8').trim();
        if (text && serial.port?.isOpen) serial.port.write(text + '\r\n', () => {});
      } catch {}
    });
  }

  function wsSend(socket, text) {
    try {
      const data  = Buffer.from(text, 'utf8');
      const frame = Buffer.allocUnsafe(data.length < 126 ? 2 + data.length : 4 + data.length);
      frame[0] = 0x81; // FIN + text opcode
      if (data.length < 126) { frame[1] = data.length; data.copy(frame, 2); }
      else                   { frame[1] = 126; frame.writeUInt16BE(data.length, 2); data.copy(frame, 4); }
      socket.write(frame);
    } catch {}
  }

  // Broadcast serial data to all connected WS clients
  if (serial.parser) {
    serial.parser.on('data', (line) => wsClients.forEach(s => wsSend(s, line)));
  }

  const server = httpMod.createServer((req, res) => {
    // Serve static files from dist/
    let filePath = pathMod.join(distDir, req.url === '/' ? 'index.html' : req.url);
    const ext = pathMod.extname(filePath);
    if (!fsMod.existsSync(filePath)) filePath = pathMod.join(distDir, 'index.html'); // SPA fallback
    const mime = mimeTypes[ext] || 'application/octet-stream';
    res.setHeader('Content-Type', mime);
    fsMod.createReadStream(filePath).pipe(res);
  });

  server.on('upgrade', wsHandshake);
  server.listen(FLEET_PORT, '0.0.0.0', () => {
    console.log(`[Fleet] HTTP server running on port ${FLEET_PORT}`);
  });
}

// Start fleet server only in production (packaged) builds
if (!isDev) startFleetServer();

