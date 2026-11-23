import React, { useState } from "react";
import "./JogPanel.css";
import { jogRel } from "../lib/motion/gcode.js";
import { toast, showConfirm } from "../lib/toast.js";
import { firmwareCommands } from "../lib/machine/firmwareCommands.js";
import { runSoftJogHoming } from "../lib/machine/softHoming.js";

export default function JogPanel({
    machinePosition,
    isConnected = false
}) {
    const [stepSize, setStepSize] = useState(10); // mm
    const [xyFeedRate, setXyFeedRate] = useState(1000); // Matches Marlin XY Homing Speed
    const [zFeedRate, setZFeedRate] = useState(100);    // Matches Marlin Z Homing Speed
    const [safeZ, setSafeZ] = useState(-5); // mm (Machine coordinate usually negative)
    const [isBusy, setIsBusy] = useState(false);

    // Send a jog command
    const jog = async (axis, dir) => {
        if (!isConnected) return toast.warning("Please connect to machine first!");
        if (isBusy) return;
        setIsBusy(true);
        window.pauseSerialPolling = true;
        try {
            let da = {};
            const feed = axis === "Z" ? zFeedRate : xyFeedRate;
            if (axis === "X") da = { dx: dir * stepSize };
            else if (axis === "Y") da = { dy: dir * stepSize };
            else if (axis === "Z") da = { dz: dir * stepSize };

            const cmds = jogRel({ ...da, feed });

            if (window.serial?.writeLine) {
                for (const line of cmds) await window.serial.writeLine(line);
            }
        } catch (e) {
            console.error("Jog failed:", e);
        } finally {
            setIsBusy(false);
            setTimeout(() => {
                window.pauseSerialPolling = false;
            }, 800);
        }
    };

    const moveToSafeZ = async () => {
        if (isBusy) return;
        if (!await showConfirm(`Move Z to absolute position ${safeZ}mm? Ensure path is clear.`)) return;

        setIsBusy(true);
        window.pauseSerialPolling = true;
        try {
            const cmd = `G53 G0 Z${safeZ}`;
            console.log("Safe Z:", cmd);
            if (window.serial?.writeLine) {
                await window.serial.writeLine(cmd);
            }
        } catch (e) {
            console.error("Safe Z failed:", e);
        } finally {
            setIsBusy(false);
            setTimeout(() => {
                window.pauseSerialPolling = false;
            }, 1000);
        }
    };

    const handleHomeClick = async () => {
        if (!isConnected) return toast.warning("Please connect to machine first!");
        if (isBusy) return;
        if (!await showConfirm("Run Soft-Jog Homing & Pull-Off on all axes? Ensure needle path is clear.")) return;

        setIsBusy(true);
        window.pauseSerialPolling = true;
        try {
            await runSoftJogHoming({
                onLog: (msg) => {
                    console.log(msg);
                }
            });
            toast.success("Homing Complete! Origin set to (0,0,0) with 10mm pull-off.");
            window.dispatchEvent(new CustomEvent('serial:homing-complete'));
            window.dispatchEvent(new CustomEvent('machine:homed'));
        } catch (e) {
            console.error("Soft homing failed:", e);
            toast.error("Homing failed: " + (e.message || e));
        } finally {
            setIsBusy(false);
            window.pauseSerialPolling = false;
        }
    };

    return (
        <div className="panel jog-panel">
            <h3 style={{ marginLeft: 10 }}>Manual Jog Control</h3>

            <div className="jog-controls-container">
                {/* XY Jog Grid */}
                <div className="jog-grid">
                    <div className="jog-cell"></div>
                    <div className="jog-cell">
                        <button className="btn jog-btn y-plus" onClick={() => jog("Y", -1)} disabled={isBusy}>Y+</button>
                    </div>
                    <div className="jog-cell"></div>

                    <div className="jog-cell">
                        <button className="btn jog-btn x-minus" onClick={() => jog("X", -1)} disabled={isBusy}>X-</button>
                    </div>
                    <div className="jog-cell">
                        <button className="btn jog-btn home-btn" onClick={handleHomeClick} disabled={isBusy} title="Home All Axes">
                            🏠
                        </button>
                    </div>
                    <div className="jog-cell">
                        <button className="btn jog-btn x-plus" onClick={() => jog("X", 1)} disabled={isBusy}>X+</button>
                    </div>

                    <div className="jog-cell"></div>
                    <div className="jog-cell">
                        <button className="btn jog-btn y-minus" onClick={() => jog("Y", 1)} disabled={isBusy}>Y-</button>
                    </div>
                    <div className="jog-cell"></div>
                </div>

                {/* Z Axis Control */}
                <div className="z-jog-column" style={{ display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'center', justifyContent: 'center' }}>
                    <button className="btn jog-btn z-plus" style={{ height: 60, width: 50 }} onClick={() => jog("Z", 1)} disabled={isBusy}>Z+</button>
                    <div style={{ color: '#666', fontSize: '0.8em' }}>Z-Axis</div>
                    <button className="btn jog-btn z-minus" style={{ height: 60, width: 50 }} onClick={() => jog("Z", -1)} disabled={isBusy}>Z-</button>
                </div>

                {/* Settings Column */}
                <div className="jog-settings">
                    <label>
                        Step Size (mm)
                        <select value={stepSize} onChange={(e) => setStepSize(Number(e.target.value))}>
                            <option value={0.01}>0.01 mm</option>
                            <option value={0.1}>0.1 mm</option>
                            <option value={1}>1.0 mm</option>
                            <option value={5}>5.0 mm</option>
                            <option value={10}>10.0 mm</option>
                            <option value={50}>50.0 mm</option>
                        </select>
                    </label>

                    <label>
                        XY Feed Rate (mm/min)
                        <input type="number" value={xyFeedRate} onChange={(e) => setXyFeedRate(Number(e.target.value))} step={50} min={10} />
                    </label>

                    <label>
                        Z Feed Rate (mm/min)
                        <input type="number" value={zFeedRate} onChange={(e) => setZFeedRate(Number(e.target.value))} step={20} min={10} />
                    </label>

                    <div className="safe-z-section">
                        <label>Safe Z Height (Abs)</label>
                        <div className="flex-row">
                            <input type="number" value={safeZ} onChange={(e) => setSafeZ(Number(e.target.value))} style={{ width: 60 }} />
                            <button className="btn secondary sm" onClick={moveToSafeZ} disabled={isBusy}>Go Safe Z</button>
                        </div>
                        <small>Uses G53 (Machine Coords)</small>
                    </div>
                </div>
            </div>

            <div className="status-display">
                <strong>Current Pos:</strong>
                {machinePosition ?
                    ` X:${machinePosition.x.toFixed(2)} Y:${machinePosition.y.toFixed(2)} Z:${machinePosition.z.toFixed(2)}`
                    : " Unknown (Connect First)"}
            </div>

            <div className="keyboard-hint">
                <small>Tip: Ensure serial connection is active in Serial Panel.</small>
            </div>
        </div>
    );
}

