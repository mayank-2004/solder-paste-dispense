import { useEffect, useRef, useState } from "react";
import { toast } from "../lib/toast.js";
import { firmwareCommands } from '../lib/machine/firmwareCommands.js';
import { runSoftJogHoming } from '../lib/machine/softHoming.js';
import "./SerialPanel.css";

export default function SerialPanel({
  onMachinePositionUpdate = null,
  isConnected = false,
  onConnect,
  onDisconnect,
  onHomingComplete,
  machinePosition = { x: 0, y: 0, z: 0 }
}) {
  const [ports, setPorts] = useState([]);
  const [path, setPath] = useState('');
  const [baud, setBaud] = useState(115200);
  const consoleEndRef = useRef(null);
  const [consoleLines, setConsoleLines] = useState([]);
  const [isHoming, setIsHoming] = useState(false);
  const isHomingRef = useRef(false);
  useEffect(() => { isHomingRef.current = isHoming; }, [isHoming]);

  const inputRef = useRef(null);
  const mPosRef = useRef(machinePosition);
  const hasReceivedPosRef = useRef(false);
  const hasConnectedOnceRef = useRef(false);
  
  const statusQueryIntervalRef = useRef(null); // M114 polling interval
           // holds the waiting-for-boot toast ID
          // setTimeout handle — cleared on disconnect
  const awaitingOkRef = useRef(null);          // one-shot callback fired on next Marlin 'ok'
          // recovery callback for late 'start' signals

  // Auto-reconnect state
  const isIntentionalDisconnectRef = useRef(false); // true when operator clicks Disconnect
  const connectRef = useRef(null);     // always-current ref to connect fn for auto-reconnect
  const isConnectedRef = useRef(isConnected);
  useEffect(() => { isConnectedRef.current = isConnected; }, [isConnected]);
  const baudRef = useRef(baud);
  const pathRef = useRef(path);

  // Prop refs — stable handles for closures registered once
  const onConnectRef = useRef(onConnect);
  const onDisconnectRef = useRef(onDisconnect);
  const onHomingCompleteRef = useRef(onHomingComplete);
  useEffect(() => { onConnectRef.current = onConnect; }, [onConnect]);
  useEffect(() => { onDisconnectRef.current = onDisconnect; }, [onDisconnect]);
  useEffect(() => { onHomingCompleteRef.current = onHomingComplete; }, [onHomingComplete]);

  useEffect(() => { mPosRef.current = machinePosition; }, [machinePosition]);
  useEffect(() => { baudRef.current = baud; }, [baud]);
  useEffect(() => { pathRef.current = path; }, [path]);

  // ── Serial port list ────────────────────────────────────────────────────────

  const refresh = async () => {
    try {
      const list = await window.serial.list();
      setPorts(list);
      setPath(prev => prev || (list[0]?.path ?? ''));
    } catch (e) {
      console.error('Failed to list serial ports', e);
      setPorts([]);
      setPath('');
    }
  };

  useEffect(() => { refresh(); }, []);

  // Native cable-pull detection — fires the moment SerialPort emits 'close' in main process
  useEffect(() => {
    if (!window.serial?.onDisconnect) return;
    const remove = window.serial.onDisconnect(() => {
      if (statusQueryIntervalRef.current) { clearInterval(statusQueryIntervalRef.current); statusQueryIntervalRef.current = null; }
      setIsHoming(false);
      hasReceivedPosRef.current = false;
        // cancel any pending boot detection
      window.pauseSerialPolling = false;
      const handler = onDisconnectRef.current;
      if (handler) handler();
    });
    return remove;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-reconnect — when the port reappears after a cable pull, reconnect without operator click
  useEffect(() => {
    if (!window.serial?.onPortAppeared) return;
    const remove = window.serial.onPortAppeared(({ path: portPath, baudRate }) => {
      if (isConnectedRef.current) return; // already connected, ignore
      setPath(portPath);
      setBaud(baudRate);
      toast.info('Machine detected — reconnecting automatically…');
      setTimeout(() => { connectRef.current?.(); }, 1500);
    });
    return remove;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Incoming serial data handler ─────────────────────────────────────────────

  useEffect(() => {
    const removeDataListener = window.serial.onData((line) => {
      const ts = new Date().toLocaleTimeString();
      const trimmed = line.trim();

      // Show ALL lines in console — position lines shown dimmed so they don't dominate
      const isStatusPos = trimmed.match(/^X\s*:/i) || trimmed.match(/^MPos:/) || trimmed.startsWith('<');
      setConsoleLines((prev) => [
        ...prev,
        { text: `[${ts}] ${trimmed}`, dim: !!isStatusPos }
      ].slice(-500));

      // Parse position
      let x = null, y = null, z = null;
      const marlinMatch = trimmed.match(/X\s*:\s*([-\d.]+).*?Y\s*:\s*([-\d.]+).*?Z\s*:\s*([-\d.]+)/i);
      if (marlinMatch) {
        x = parseFloat(marlinMatch[1]);
        y = parseFloat(marlinMatch[2]);
        z = parseFloat(marlinMatch[3]);
      } else {
        const grblMatch = trimmed.match(/(?:MPos|WPos):([-\d.]+),([-\d.]+),([-\d.]+)/);
        if (grblMatch) {
          x = parseFloat(grblMatch[1]);
          y = parseFloat(grblMatch[2]);
          z = parseFloat(grblMatch[3]);
        }
      }

      if (x !== null && y !== null && z !== null) {
        hasReceivedPosRef.current = true;
        if (onMachinePositionUpdate) onMachinePositionUpdate({ x, y, z });
      }

      if (trimmed.includes('z_min:')) {
        const triggered = /z_min:\s*TRIGGERED/i.test(trimmed);
        window.dispatchEvent(new CustomEvent(
          triggered ? 'endstop-z-probe-triggered' : 'endstop-z-probe-open'
        ));
      }

      
      // Handle GRBL Alarms
      if (/^ALARM:/i.test(trimmed)) {
        if (isHomingRef.current) {
          // Normal expected event during soft-jog homing when limit switch is contacted
          console.log("[Homing] Switch contact alarm received (tackled by soft homing):", trimmed);
        } else if (awaitingOkRef.current) {
          console.error("GRBL Alarm during homing:", trimmed);
          awaitingOkRef.current = null;
          setIsHoming(false);
          toast.error("Operation Failed: " + trimmed);
          window.dispatchEvent(new CustomEvent("serial:homing-failed"));
        } else {
          toast.error("GRBL " + trimmed);
        }
      }

      // Homing ok-waiter
      if (awaitingOkRef.current && /^ok\b/i.test(trimmed)) {
        const cb = awaitingOkRef.current;
        awaitingOkRef.current = null;
        cb();
      }
    });
    return removeDataListener;
  }, []);

  // Auto-scroll console
  useEffect(() => {
    if (consoleEndRef.current) {
      consoleEndRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [consoleLines]);

  // Cleanup on unmount
  useEffect(() => () => {
    if (statusQueryIntervalRef.current) clearInterval(statusQueryIntervalRef.current);
  }, []);

  // ── Connection logic ─────────────────────────────────────────────────────────
    const connectTo = async (targetPath, targetBaud) => {
    if (!targetPath) return toast.warning("Select a serial port first.");
    try {
      hasReceivedPosRef.current = false;
      awaitingOkRef.current = null;
      setIsHoming(false);
      await window.serial.open({ path: targetPath, baudRate: targetBaud });
      if (onConnectRef.current) onConnectRef.current();

      const isReconnect = hasConnectedOnceRef.current;
      if (!isReconnect) hasConnectedOnceRef.current = true;

      
      toast.success("Connected!");

      // ESP32 GRBL takes 3-4 s to boot after DTR reset. We wait up to 6 s for the
      // firmware welcome banner ("Grbl" / "FluidNC" / "GRBL") to arrive before
      // homing begins. This prevents commands being sent before the controller is ready.
      await new Promise((resolve) => {
        const banner = /grbl|fluidnc/i;
        let resolved = false;
        const unsub = window.serial.onData((line) => {
          if (!resolved && banner.test(line)) {
            resolved = true;
            unsub();
            clearTimeout(timer);
            setTimeout(resolve, 300); // small extra settle time after banner
          }
        });
        // Fallback: if banner never arrives in 6 s, proceed anyway
        const timer = setTimeout(() => {
          if (!resolved) { resolved = true; try { unsub(); } catch {} resolve(); }
        }, 6000);
      });

      setIsHoming(true);
      window.pauseSerialPolling = true; // ensure background polling is paused during homing

      try {
        await runSoftJogHoming({
          onLog: (msg, isInfo) => {
            const ts = new Date().toLocaleTimeString();
            setConsoleLines(prev => [...prev, {
              text: `[${ts}] ${msg}`,
              dim: false,
              info: isInfo
            }].slice(-500));
          }
        });

        window.pauseSerialPolling = false;
        hasReceivedPosRef.current = true;
        setIsHoming(false);
        toast.success('Homing Complete! Origin set to (0,0,0) with 10mm pull-off.');
        if (onHomingCompleteRef.current) onHomingCompleteRef.current();
        window.dispatchEvent(new CustomEvent('serial:homing-complete'));
        window.dispatchEvent(new CustomEvent('machine:homed'));
        startStatusQuery();
      } catch (homeErr) {
        console.error('[SoftHoming]', homeErr);
        window.pauseSerialPolling = false;
        setIsHoming(false);
        const ts = new Date().toLocaleTimeString();
        setConsoleLines(prev => [...prev, {
          text: `[${ts}] [ERROR] ${homeErr.message || homeErr}`,
          dim: false,
          info: false
        }].slice(-500));
        toast.error(`Homing failed: ${homeErr.message || homeErr}`);
        startStatusQuery();
      }
    } catch (e) {
      console.error('[Connect]', e); 
      toast.error(`Connect failed: ${e?.message || e}`);
    }
  };

  connectRef.current = connectTo; // always points to the latest connect closure

  // Manual connect button handler
  const connect = async () => {
    isIntentionalDisconnectRef.current = false;
    await connectTo(path, baud);
  };

  // Manual disconnect button handler
  const disconnect = async () => {
    isIntentionalDisconnectRef.current = true;
    stopStatusQuery();
    try { await window.serial.close(); } catch { }
    setIsHoming(false);
    
    awaitingOkRef.current = null;
    window.pauseSerialPolling = false;
    if (onDisconnectRef.current) onDisconnectRef.current();
  };


  // ── GRBL '?' real-time status polling ──────────────────────────────────────
  const stopStatusQuery = () => {
    if (statusQueryIntervalRef.current) {
      clearInterval(statusQueryIntervalRef.current);
      statusQueryIntervalRef.current = null;
    }
  };

  const startStatusQuery = () => {
    stopStatusQuery();
    let consecutiveFailures = 0;
    statusQueryIntervalRef.current = setInterval(async () => {
      if (window.pauseSerialPolling) return;
      try {
        if (window.serial.writeRaw) {
          await window.serial.writeRaw('?');
        } else {
          await window.serial.writeLine('?');
        }
        consecutiveFailures = 0;
      } catch {
        consecutiveFailures++;
        if (consecutiveFailures >= 3 && !isIntentionalDisconnectRef.current) {
          consecutiveFailures = 0;
          stopStatusQuery();
          // main.js will emit serial:disconnected — onDisconnect handler will clean up
        }
      }
    }, 300);
  };

  // ── Manual G-code send ───────────────────────────────────────────────────────

  const sendCommand = async (cmd) => {
    if (!isConnected) return;
    const ts = new Date().toISOString();
    setConsoleLines((prev) => [...prev, `[SEND] - ${ts} - ${cmd}`].slice(-500));
    try {
      await window.serial.writeLine(cmd);
    } catch (e) {
      toast.error(`Send failed: ${e.message || e}`);
    }
  };

  const sendLine = async () => {
    const line = inputRef.current?.value.trim();
    if (!line) return;
    inputRef.current.value = '';
    await sendCommand(line);
  };

  const sendFile = async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const text = await f.text();
    try {
      await window.serial.sendGcode(text);
    } catch (err) {
      toast.error(`Send file failed: ${err.message || err}`);
    }
    e.target.value = '';
  };

  // ── Render ───────────────────────────────────────────────────────────────────

  return (
    <div className="panel serial-panel">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <h3 style={{ marginTop: 10, marginLeft: 8 }}>
          Machine Connectivity
          {isConnected && (
            <span className="text-success" style={{ fontSize: '0.6em', background: 'rgba(0, 232, 122, 0.1)', color: 'white', padding: '2px 6px', borderRadius: 4, marginLeft: 8, verticalAlign: 'middle' }}>
              CONNECTED
            </span>
          )}

        </h3>

        {/* Machine Position Display */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          {isConnected && (isHoming || !hasReceivedPosRef.current) && (
            <span style={{ fontSize: '0.7em', fontWeight: 'bold', background: '#ffaa00', color: 'black', padding: '3px 8px', borderRadius: 4, textTransform: 'uppercase', animation: 'pulse 1.5s infinite' }}>
              Homing...
            </span>
          )}
          {isConnected && !isHoming && hasReceivedPosRef.current && (
            <span style={{ fontSize: '0.7em', fontWeight: 'bold', background: '#00c49a', color: 'black', padding: '3px 8px', borderRadius: 4, textTransform: 'uppercase' }}>
              Position Known
            </span>
          )}
          <div style={{
            background: '#222', color: '#0f0', fontFamily: 'monospace',
            padding: '4px 8px', borderRadius: 4, fontSize: '0.9em',
            display: 'flex', gap: '12px',
          }}>
            <span>X: {machinePosition.x.toFixed(2)}</span>
            <span>Y: {machinePosition.y.toFixed(2)}</span>
            <span>Z: {machinePosition.z.toFixed(2)}</span>
          </div>
        </div>
      </div>

      <div className="flex-row" style={{ marginTop: 8, paddingBottom: 12, borderBottom: '1px solid #444', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
        <button className="btn secondary" onClick={refresh} disabled={isConnected}>Refresh</button>

        <select value={baud} onChange={e => setBaud(Number(e.target.value))} style={{ width: 90 }} disabled={isConnected}>
          <option value={115200}>115200</option>
          <option value={57600}>57600</option>
          <option value={38400}>38400</option>
          <option value={19200}>19200</option>
          <option value={9600}>9600</option>
        </select>

        <select 
          value={path} 
          onChange={e => setPath(e.target.value)} 
          style={{ minWidth: 140, maxWidth: 260, flex: '1 1 160px', overflow: 'hidden', textOverflow: 'ellipsis' }} 
          disabled={isConnected}
        >
          {ports.length === 0
            ? <option value="">(no serial ports found)</option>
            : ports.map(p => {
              const label = p.manufacturer ? `${p.path} (${p.manufacturer})` : (p.friendly || p.path);
              return <option key={p.path} value={p.path}>{label}</option>;
            })
          }
        </select>

        {isConnected
          ? <button className="btn secondary" onClick={disconnect}>Disconnect</button>
          : <button className="btn primary" onClick={connect} disabled={!path}>Connect</button>
        }

        <label className="btn secondary" style={{ fontSize: '0.8em', padding: '6px 10px' }}>
          Send file
          <input type="file" accept=".gcode,.nc,.txt" style={{ display: 'none' }} onChange={sendFile} disabled={!isConnected} />
        </label>
      </div>

      <div className="serial-layout">
        {/* Left Panel: Control Grid */}
        <div className="control-pane">
          <h3>Control</h3>
          <div className="control-grid-5" style={{ marginTop: 'auto' }}>
            <button className="btn-dark small" onClick={() => { sendCommand(firmwareCommands.homeX); window.dispatchEvent(new CustomEvent('machine:homed')); }}>Home<br />X</button>
            <button className="btn-dark small" onClick={() => { sendCommand(firmwareCommands.homeY); window.dispatchEvent(new CustomEvent('machine:homed')); }}>Home<br />Y</button>
            <button className="btn-dark small" onClick={() => { sendCommand(firmwareCommands.homeZ); window.dispatchEvent(new CustomEvent('machine:homed')); }}>Home<br />Z</button>
          </div>
        </div>

        {/* Right Panel: Formatted Console */}
        <div className="console-pane">
          <div className="console-window">
            {consoleLines.map((l, i) => {
              const entry = typeof l === 'object' ? l : { text: l, dim: false, info: false };
              return (
                <div key={i} style={{
                  color: entry.info ? '#00c49a' : entry.dim ? '#555' : '#ccc',
                  fontFamily: 'monospace',
                  fontSize: '0.82em',
                  lineHeight: '1.4',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-all',
                }}>
                  {entry.text}
                </div>
              );
            })}
            <div ref={consoleEndRef} />
          </div>
          <div className="console-input-row">
            <button className="btn-send" onClick={sendLine} disabled={!isConnected}>Send</button>
            <input
              ref={inputRef}
              placeholder="G-code command..."
              onKeyDown={(e) => e.key === 'Enter' && sendLine()}
              disabled={!isConnected}
            />
          </div>
        </div>
      </div>
    </div>
  );
}







