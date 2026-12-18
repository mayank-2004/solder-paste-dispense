"""
Python Vision Co-Processor for Glue Dispensing Machine
=======================================================
Architecture: FastAPI server that exclusively owns the USB camera.
- Streams smooth MJPEG video to the React frontend at /video_feed
- Detects fiducials via Hough Circle Transform and calculates offsets
- Reports sharpness score for future Z-axis Auto-Focus logic
- Exposes REST API for React to trigger detection and read results
"""

import cv2
import numpy as np
import threading
import time
import os
import json
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse, JSONResponse
from pydantic import BaseModel

# ──────────────────────────────────────────────
# Configuration
# ──────────────────────────────────────────────
CAMERA_INDEX = 1          # Machine USB webcam index — auto-scan will also try 0 and 2 if this fails
FRAME_WIDTH  = 1280
FRAME_HEIGHT = 720
MJPEG_QUALITY = 85        # JPEG quality 0-100 (higher = better quality, more bandwidth)
DETECTION_INTERVAL = 0.06 # Real-time 60ms detection response for responsive motion tracking

# Hough Circle parameters — matched to Glue-dispensing proven values
HOUGH_DP          = 1.2
HOUGH_MIN_DIST    = 22    # Allow inner metal pad to be found even if outer clearance ring is also detected
HOUGH_PARAM1      = 80    # Canny upper threshold
HOUGH_PARAM2      = 22    # Accumulator threshold
HOUGH_MIN_RADIUS  = 10    # Min fiducial radius in px
HOUGH_MAX_RADIUS  = 80    # Max fiducial radius in px
PX_PER_MM         = 98.5  # Calibrated pixels-per-mm

# ──────────────────────────────────────────────
# Shared state (thread-safe via a lock)
# ──────────────────────────────────────────────
state_lock = threading.Lock()
shared_state = {
    "detecting":     False,    # Is active detection enabled?
    "locked":        False,    # True when confirmed fiducial is tracked
    "confidence":    0.0,      # Current detection confidence score (0.0 to 1.0)
    "circles":       [],       # List of detected circles [{x, y, r, offset_dx, offset_dy}]
    "best_circle":   None,     # The single best/nearest-to-crosshair circle
    "offset_dx":     0.0,      # mm offset to move camera crosshair onto best circle
    "offset_dy":     0.0,
    "sharpness":     0.0,      # Laplacian variance (higher = sharper = more in-focus)
    "frame_count":   0,
    "camera_ok":     True,
    "tried_indices": [],       # Populated if camera open failed — lists all indices tried
}

# ──────────────────────────────────────────────
# Lens distortion calibration state
# ──────────────────────────────────────────────
CALIBRATION_DIR  = os.path.join(os.path.dirname(__file__), "calibration_frames")
CALIBRATION_FILE = os.path.join(os.path.dirname(__file__), "lens_calibration.json")
CHESSBOARD_SIZE  = (9, 6)   # inner corners (columns, rows) on your printed pattern

calib_lock = threading.Lock()
calib_state = {
    "calibrated":    False,
    "camera_matrix": None,   # 3×3 np array, None until computed
    "dist_coeffs":   None,   # 1×5 np array, None until computed
    "captures":      0,      # number of accepted calibration frames
    "rms_error":     None,
}

def _load_calibration():
    """Try to restore lens calibration from the saved JSON file on disk."""
    if not os.path.exists(CALIBRATION_FILE):
        return
    try:
        with open(CALIBRATION_FILE, "r") as f:
            data = json.load(f)
        mtx = np.array(data["camera_matrix"], dtype=np.float64)
        dist = np.array(data["dist_coeffs"], dtype=np.float64)
        with calib_lock:
            calib_state["camera_matrix"] = mtx
            calib_state["dist_coeffs"]   = dist
            calib_state["calibrated"]    = True
            calib_state["rms_error"]     = data.get("rms_error")
            calib_state["captures"]      = data.get("captures", 0)
        print(f"[Calibration] Loaded from {CALIBRATION_FILE} (RMS={data.get('rms_error')})")
    except Exception as e:
        print(f"[Calibration] Load failed: {e}")

_load_calibration()

# ──────────────────────────────────────────────
# Camera configuration (index + resolution, persisted to disk)
# ──────────────────────────────────────────────
CAMERA_CONFIG_FILE = os.path.join(os.path.dirname(__file__), "camera_config.json")

def _load_camera_config():
    """Restore camera index and resolution from camera_config.json (if it exists)."""
    global CAMERA_INDEX, FRAME_WIDTH, FRAME_HEIGHT
    if not os.path.exists(CAMERA_CONFIG_FILE):
        return
    try:
        with open(CAMERA_CONFIG_FILE, "r") as f:
            cfg = json.load(f)
        CAMERA_INDEX = int(cfg.get("index",  CAMERA_INDEX))
        FRAME_WIDTH  = int(cfg.get("width",  FRAME_WIDTH))
        FRAME_HEIGHT = int(cfg.get("height", FRAME_HEIGHT))
        print(f"[Camera] Config loaded: index={CAMERA_INDEX} {FRAME_WIDTH}x{FRAME_HEIGHT}")
    except Exception as e:
        print(f"[Camera] Config load failed: {e}")

_load_camera_config()

# ──────────────────────────────────────────────
# Camera capture (runs in a dedicated background thread)
# ──────────────────────────────────────────────
latest_frame = None
frame_lock = threading.Lock()
camera_thread_running = True
camera_stop_event = threading.Event()
camera_thread_ref = None
camera_cap = None          # Global reference so API endpoints can adjust camera properties

def camera_loop():
    """
    Continuously reads frames from the USB camera and stores the latest one.
    Runs in its own daemon thread so it never blocks the web server or the
    vision analysis thread.
    """
    global latest_frame, camera_cap
    _backend = cv2.CAP_DSHOW if os.name == 'nt' else cv2.CAP_V4L2

    # Auto-scan camera indices: try the configured index first, then scan 0→2
    # This handles cases where Windows re-assigns the USB camera to a different index
    indices_to_try = [CAMERA_INDEX] + [i for i in range(3) if i != CAMERA_INDEX]
    cap = None
    opened_index = None

    for idx in indices_to_try:
        try:
            print(f"[Vision] Trying camera index {idx}...")
            candidate = cv2.VideoCapture(idx, _backend)
            if candidate is not None and candidate.isOpened():
                # Read a test frame to confirm the camera actually works
                ret, _ = candidate.read()
                if ret:
                    cap = candidate
                    opened_index = idx
                    print(f"[Vision] Camera found at index {idx}")
                    break
                else:
                    candidate.release()
            else:
                if candidate is not None:
                    candidate.release()
        except Exception as e:
            print(f"[Vision] Exception trying index {idx}: {e}")

    if cap is None or not cap.isOpened():
        print(f"[Vision] ERROR: No camera found on indices {indices_to_try}. Check USB connection.")
        with state_lock:
            shared_state["camera_ok"] = False
            shared_state["tried_indices"] = indices_to_try
        return

    try:
        cap.set(cv2.CAP_PROP_FRAME_WIDTH,  FRAME_WIDTH)
        cap.set(cv2.CAP_PROP_FRAME_HEIGHT, FRAME_HEIGHT)
        cap.set(cv2.CAP_PROP_FPS, 30)
        cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)  # Minimize latency
    except Exception as e:
        print(f"[Vision] Warning: Failed to set camera properties: {e}")

    camera_cap = cap  # Expose to API endpoints for live property changes
    with state_lock:
        shared_state["camera_ok"] = True
    print(f"[Vision] Camera opened on index {opened_index} ({FRAME_WIDTH}x{FRAME_HEIGHT})")


    while camera_thread_running and not camera_stop_event.is_set():
        ret, frame = cap.read()
        if ret:
            with frame_lock:
                latest_frame = frame
            with state_lock:
                shared_state["frame_count"] += 1
        else:
            time.sleep(0.01)

    camera_cap = None
    cap.release()
    print("[Vision] Camera released.")



def get_effective_px_per_mm(frame_width: int) -> float:
    base_val = float(PX_PER_MM)
    if frame_width <= 0 or frame_width == 1280:
        return base_val
    return base_val * (float(frame_width) / 1280.0)


def refine_fiducial_to_metal_pad(gray: np.ndarray, px: int, py: int, pr: int):
    """
    HoughCircles frequently locks onto the dark solder-mask clearance ring
    (larger than the copper/HASL pad). Snap centre + radius to the bright
    metallic pad so downstream isolation/fill checks see the real fiducial.
    """
    h, w = gray.shape[:2]
    margin = max(pr + 8, int(pr * 1.15))
    x1, y1 = max(0, px - margin), max(0, py - margin)
    x2, y2 = min(w, px + margin), min(h, py + margin)
    roi = gray[y1:y2, x1:x2]
    if roi.size < 25:
        return px, py, pr

    blurred = cv2.GaussianBlur(roi, (5, 5), 0)
    roi_cx, roi_cy = px - x1, py - y1
    ry_i, rx_i = np.ogrid[:roi.shape[0], :roi.shape[1]]
    in_circle = np.hypot(rx_i - roi_cx, ry_i - roi_cy) <= max(10, pr * 1.12)
    circle_vals = blurred[in_circle]
    if circle_vals.size < 25:
        return px, py, pr
    otsu_t, _ = cv2.threshold(circle_vals.reshape(-1, 1), 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    _, thresh = cv2.threshold(blurred, float(otsu_t), 255, cv2.THRESH_BINARY)
    contours, _ = cv2.findContours(thresh, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)

    best_cnt = None
    best_score = float("inf")
    expected_area = max(1.0, np.pi * (pr * pr))

    for cnt in contours or []:
        area = cv2.contourArea(cnt)
        if area < 12:
            continue
        peri = cv2.arcLength(cnt, True)
        if peri <= 0:
            continue
        circularity = (4 * np.pi * area) / (peri * peri)
        if circularity < 0.35:
            continue
        M = cv2.moments(cnt)
        if M["m00"] == 0:
            continue
        cx_cnt = M["m10"] / M["m00"]
        cy_cnt = M["m01"] / M["m00"]
        dist = np.hypot(cx_cnt - roi_cx, cy_cnt - roi_cy)
        size_ratio = area / expected_area
        if size_ratio > 1.35 or dist > max(pr * 1.15, 18):
            continue
        score = dist + abs(size_ratio - 0.55) * 12.0
        if score < best_score:
            best_score = score
            best_cnt = cnt

    if best_cnt is not None:
        (fx, fy), fr = cv2.minEnclosingCircle(best_cnt)
        if max(20, pr * 0.42) <= fr <= pr * 1.15:
            return int(round(x1 + fx)), int(round(y1 + fy)), int(round(fr))

    # Fallback: radial brightness drop (metal -> dark clearance)
    max_r = min(pr + 6, px, py, w - px - 1, h - py - 1)
    if max_r >= 8:
        ys, xs = np.ogrid[-max_r:max_r + 1, -max_r:max_r + 1]
        dist_map = np.sqrt(xs.astype(np.float32) ** 2 + ys.astype(np.float32) ** 2)
        patch = gray[py - max_r:py + max_r + 1, px - max_r:px + max_r + 1]
        if patch.shape == dist_map.shape:
            profile = []
            for r in range(2, max_r):
                ring = (dist_map >= r - 0.5) & (dist_map < r + 0.5)
                profile.append(float(patch[ring].mean()) if np.any(ring) else 0.0)
            if len(profile) >= 4:
                diffs = np.diff(np.asarray(profile, dtype=np.float32))
                best_r, best_drop = None, 10.0
                for i, drop in enumerate(diffs):
                    r = i + 2
                    if r < max(6, int(pr * 0.30)) or r > pr:
                        continue
                    if drop > best_drop:
                        best_drop = float(drop)
                        best_r = r
                if best_r is not None:
                    return px, py, int(best_r)

    return px, py, pr


def get_pad_geometric_center(gray: np.ndarray, px: int, py: int, pr: int):
    """
    Computes the glare-immune subpixel geometric centre of a metallic fiducial pad
    using ring-relative midpoint thresholding + convexHull + minEnclosingCircle.
    """
    h, w = gray.shape[:2]
    bs = max(24, int(pr * 1.85))
    x1, y1 = max(0, int(px) - bs), max(0, int(py) - bs)
    x2, y2 = min(w, int(px) + bs), min(h, int(py) + bs)
    if x2 - x1 < 12 or y2 - y1 < 12:
        return None
    roi = gray[y1:y2, x1:x2]
    rcx, rcy = float(px - x1), float(py - y1)
    ry, rx = np.ogrid[:roi.shape[0], :roi.shape[1]]
    rd = np.hypot(rx - rcx, ry - rcy)
    cz = rd <= pr * 0.90
    rz = (rd >= pr * 1.20) & (rd <= pr * 1.65)
    if not np.any(cz) or not np.any(rz):
        return None
    cmed = float(np.median(roi[cz]))
    rmed = float(np.median(roi[rz]))
    seg_t = int(max(75, min(195, (cmed + rmed) * 0.5)))
    _, th = cv2.threshold(cv2.GaussianBlur(roi, (5, 5), 0), seg_t, 255, cv2.THRESH_BINARY)
    th = cv2.morphologyEx(th, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)))
    cnts, _ = cv2.findContours(th, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not cnts:
        return None
    best_cnt = None
    best_score = float("inf")
    exp_area = np.pi * (pr * pr)
    for c in cnts:
        area = cv2.contourArea(c)
        if area < exp_area * 0.35 or area > exp_area * 2.2:
            continue
        if cv2.pointPolygonTest(c, (rcx, rcy), False) >= 0:
            best_cnt = c
            break
        M = cv2.moments(c)
        if M["m00"] == 0:
            continue
        d = np.hypot(M["m10"] / M["m00"] - rcx, M["m01"] / M["m00"] - rcy)
        if d < best_score:
            best_score = d
            best_cnt = c
    if best_cnt is None:
        return None
    hull = cv2.convexHull(best_cnt)
    (fx, fy), fr = cv2.minEnclosingCircle(hull)
    if fr < max(10.0, pr * 0.55) or fr > pr * 1.55:
        return None
    if np.hypot(fx - rcx, fy - rcy) > pr * 0.85:
        return None
    return float(x1 + fx), float(y1 + fy), float(fr)


def get_frame() -> np.ndarray | None:
    with frame_lock:
        if latest_frame is None:
            return None
        frame = latest_frame.copy()
    with calib_lock:
        if calib_state["calibrated"] and calib_state["camera_matrix"] is not None:
            frame = cv2.undistort(frame, calib_state["camera_matrix"], calib_state["dist_coeffs"])
    return frame


# ──────────────────────────────────────────────
# Vision Analysis (runs in a dedicated background thread)
# ──────────────────────────────────────────────
def vision_loop():
    """
    Continuously analyses frames for fiducials and sharpness.
    Ported from Glue-dispensing's proven central-ROI + 8-sector + convexHull pipeline.
    """
    sticky_best_circle = None
    lock_decay_frames = 0

    while camera_thread_running:
        frame = get_frame()
        if frame is None:
            time.sleep(DETECTION_INTERVAL)
            continue

        with state_lock:
            is_detecting = shared_state["detecting"]

        h, w = frame.shape[:2]
        cx, cy = w // 2, h // 2  # Crosshair centre in pixels

        # ── Sharpness (Laplacian Variance) ──────────────────────────
        gray        = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        small_gray  = cv2.resize(gray, (320, 180), interpolation=cv2.INTER_NEAREST)
        sharpness   = float(cv2.Laplacian(small_gray, cv2.CV_16S).var())

        # ── Fiducial Detection ───────────────────────────────────────
        detected_circles = []
        best_circle = None
        offset_dx = 0.0
        offset_dy = 0.0
        locked_state = False
        conf_state = 0.0

        if is_detecting:
            # Crop central 600x600 region around crosshair (ignores outer ring-light glare & white bed)
            roi_w = min(600, w)
            roi_h = min(600, h)
            rx1 = (w - roi_w) // 2
            ry1 = (h - roi_h) // 2
            gray_crop = gray[ry1:ry1 + roi_h, rx1:rx1 + roi_w]

            clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
            enhanced = clahe.apply(gray_crop)
            blurred = cv2.GaussianBlur(enhanced, (7, 7), 1.5)

            exp_radius_mm = 0.5
            eff_px_mm = get_effective_px_per_mm(w)
            hough_min_r = max(6, int(exp_radius_mm * 0.35 * eff_px_mm))
            hough_max_r = min(120, int(exp_radius_mm * 1.80 * eff_px_mm))

            raw = cv2.HoughCircles(
                blurred, cv2.HOUGH_GRADIENT, dp=HOUGH_DP, minDist=HOUGH_MIN_DIST,
                param1=HOUGH_PARAM1, param2=HOUGH_PARAM2,
                minRadius=hough_min_r, maxRadius=hough_max_r
            )

            candidate_list = []
            if raw is not None:
                for (cpx, cpy, pr) in np.round(raw[0, :]).astype(int):
                    candidate_list.append((int(cpx + rx1), int(cpy + ry1), int(pr)))

            try:
                blk = max(31, min(65, int(exp_radius_mm * 1.2 * eff_px_mm) | 1))
                if blk % 2 == 0:
                    blk += 1
                adap = cv2.adaptiveThreshold(
                    blurred, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY, blk, -6
                )
                c_contours, _ = cv2.findContours(adap, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
                min_c_area = np.pi * (hough_min_r ** 2) * 0.65
                max_c_area = np.pi * (hough_max_r ** 2) * 1.45
                for cnt in c_contours or []:
                    c_area = cv2.contourArea(cnt)
                    if c_area < min_c_area or c_area > max_c_area:
                        continue
                    c_peri = cv2.arcLength(cnt, True)
                    if c_peri <= 0:
                        continue
                    c_circ = (4.0 * np.pi * c_area) / (c_peri * c_peri)
                    if c_circ < 0.62:
                        continue
                    (fx, fy), fr = cv2.minEnclosingCircle(cnt)
                    fx_full, fy_full, fr_int = int(round(fx + rx1)), int(round(fy + ry1)), int(round(fr))
                    if fr_int < hough_min_r or fr_int > hough_max_r:
                        continue
                    if not any(np.hypot(fx_full - ex, fy_full - ey) < max(12, fr_int * 0.6) for (ex, ey, _) in candidate_list):
                        candidate_list.append((fx_full, fy_full, fr_int))
            except Exception:
                pass

            if candidate_list:
                for (raw_px, raw_py, raw_pr) in candidate_list:
                    rx_p, ry_p, rr_p = refine_fiducial_to_metal_pad(gray, raw_px, raw_py, int(raw_pr))
                    px, py, pr = rx_p, ry_p, rr_p
                    if (rx_p, ry_p, rr_p) != (raw_px, raw_py, int(raw_pr)) and rr_p < int(raw_pr) * 0.85:
                        def _quick_contrast(cx0, cy0, cr0):
                            b0 = int(cr0 * 1.8)
                            xa, ya = max(0, cx0 - b0), max(0, cy0 - b0)
                            xb, yb = min(w, cx0 + b0), min(h, cy0 + b0)
                            p0 = gray[ya:yb, xa:xb]
                            if p0.size < 25: return -999.0
                            yy0, xx0 = np.ogrid[:p0.shape[0], :p0.shape[1]]
                            dd = np.hypot(xx0 - (cx0 - xa), yy0 - (cy0 - ya))
                            cz0, rz0 = dd <= cr0 * 0.9, (dd >= cr0 * 1.2) & (dd <= cr0 * 1.65)
                            if not np.any(cz0) or not np.any(rz0): return -999.0
                            return float(np.median(p0[cz0])) - float(np.median(p0[rz0]))
                        if _quick_contrast(rx_p, ry_p, rr_p) < _quick_contrast(raw_px, raw_py, int(raw_pr)) - 4.0:
                            px, py, pr = raw_px, raw_py, int(raw_pr)

                    if any(np.hypot(px - c["pixel_x"], py - c["pixel_y"]) < max(12, pr * 0.6) for c in detected_circles):
                        continue

                    box_size = int(pr * 2.5)
                    x1, y1 = max(0, px - box_size), max(0, py - box_size)
                    x2, y2 = min(w, px + box_size), min(h, py + box_size)
                    if x2 - x1 < 5 or y2 - y1 < 5:
                        continue

                    roi = gray[y1:y2, x1:x2]
                    roi_cx, roi_cy = px - x1, py - y1
                    ry_idx, rx_idx = np.ogrid[:roi.shape[0], :roi.shape[1]]
                    r_dist = np.hypot(rx_idx - roi_cx, ry_idx - roi_cy)
                    r_ang = np.arctan2(ry_idx - roi_cy, rx_idx - roi_cx)

                    core_zone = r_dist <= (pr * 0.90)
                    inner_zone = r_dist <= max(2.0, pr * 0.38)
                    annular_zone = (r_dist >= pr * 0.48) & (r_dist <= pr * 0.90)
                    edge_rim_zone = (r_dist >= pr * 0.92) & (r_dist <= pr * 1.12)
                    ring_zone = (r_dist >= pr * 1.20) & (r_dist <= pr * 1.65)

                    if not np.any(core_zone) or not np.any(ring_zone):
                        continue

                    core_pixels = roi[core_zone]
                    ring_pixels = roi[ring_zone]
                    core_mean = float(core_pixels.mean())
                    core_median = float(np.median(core_pixels))
                    core_p90 = float(np.percentile(core_pixels, 90))
                    ring_median = float(np.median(ring_pixels))
                    edge_rim_v = float(np.mean(roi[edge_rim_zone])) if np.any(edge_rim_zone) else ring_median
                    inner_core_mean = float(roi[inner_zone].mean()) if np.any(inner_zone) else core_mean
                    annular_mean = float(roi[annular_zone].mean()) if np.any(annular_zone) else core_mean

                    # CHECK 0: Through-Hole Rejection
                    if inner_core_mean < 95 and ((inner_core_mean < core_mean - 28) or (annular_mean - inner_core_mean > 26)):
                        continue

                    # CHECK 1: Core Brightness
                    if core_median < 55:
                        continue

                    # CHECK 2: Physical Size Constraint
                    radius_mm = pr / eff_px_mm
                    min_allow_r = max(0.17, exp_radius_mm * 0.34)
                    max_allow_r = min(1.25, exp_radius_mm * 1.55)
                    if radius_mm < min_allow_r or radius_mm > max_allow_r:
                        continue

                    # CHECK 3: Local Isolation Contrast (metal pad vs olive clearance ring)
                    isolation_contrast = core_median - ring_median
                    if isolation_contrast < 10:
                        continue

                    # CHECK 4: 8-Sector 360-degree Clearance Ring Check (1.20r - 1.65r)
                    dark_sectors = 0
                    adj_bright = 0
                    prev_bright = False
                    for s_i in range(8):
                        a_lo = -np.pi + s_i * (np.pi / 4.0)
                        a_hi = a_lo + (np.pi / 4.0)
                        sec_mask = ring_zone & (r_ang >= a_lo) & (r_ang < a_hi)
                        if np.any(sec_mask):
                            sec_med = float(np.median(roi[sec_mask]))
                            is_dark = sec_med < (core_median - 10) and sec_med < 175
                            if is_dark:
                                dark_sectors += 1
                                prev_bright = False
                            else:
                                if prev_bright:
                                    adj_bright += 1
                                prev_bright = True
                        else:
                            dark_sectors += 1
                            prev_bright = False
                    if dark_sectors < 7 or adj_bright > 0:
                        continue

                    # CHECK 5: Ring-Light Reflection, Green Glare & Pure-White Silkscreen Rejection
                    if core_median > 205 and ring_median > 155:
                        continue
                    if core_p90 >= 195 and edge_rim_v >= 122 and (edge_rim_v - ring_median) >= 12:
                        continue  # Gaussian ring-light LED reflection on glossy solder mask

                    if 0 <= px < w and 0 <= py < h:
                        c_box = max(2, int(pr * 0.45))
                        c_x1, c_y1 = max(0, px - c_box), max(0, py - c_box)
                        c_x2, c_y2 = min(w, px + c_box), min(h, py + c_box)
                        c_patch = frame[c_y1:c_y2, c_x1:c_x2]
                        if c_patch.size > 0:
                            b_c, g_c, r_c = cv2.mean(c_patch)[:3]
                            if g_c > r_c + 15 and g_c > b_c + 15 and core_mean > 140:
                                continue  # Glare reflection on green solder mask
                            if core_median > 205 and r_c > 200 and g_c > 200 and b_c > 200 and abs(r_c - b_c) < 18:
                                continue  # Pure white silkscreen

                    # CHECK 6: Ring-Relative Solid Fill (handles matte grey pads & shiny HASL domes)
                    fill_thresh = min(core_median - 6, ring_median + 8)
                    if float(np.mean(core_pixels > fill_thresh)) < 0.60:
                        continue

                    # CHECK 7: Connected-Blob Shape & Area Check (kills square pad corners & traces)
                    seg_thresh = int(max(75, min(195, (core_median + ring_median) * 0.5)))
                    blurred_roi = cv2.GaussianBlur(roi, (5, 5), 0)
                    _, thresh = cv2.threshold(blurred_roi, seg_thresh, 255, cv2.THRESH_BINARY)
                    thresh = cv2.morphologyEx(thresh, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)))
                    contours, _ = cv2.findContours(thresh, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
                    if not contours:
                        continue

                    best_cnt = None
                    min_dist = float('inf')
                    for cnt in contours:
                        if cv2.pointPolygonTest(cnt, (float(roi_cx), float(roi_cy)), False) >= 0:
                            best_cnt = cnt
                            break
                        M = cv2.moments(cnt)
                        if M["m00"] == 0:
                            continue
                        cx_cnt = int(M["m10"] / M["m00"])
                        cy_cnt = int(M["m01"] / M["m00"])
                        d = (cx_cnt - roi_cx) ** 2 + (cy_cnt - roi_cy) ** 2
                        if d < min_dist:
                            min_dist = d
                            best_cnt = cnt

                    if best_cnt is None:
                        continue

                    hull = cv2.convexHull(best_cnt)
                    area = cv2.contourArea(hull)
                    perimeter = cv2.arcLength(hull, True)
                    if perimeter == 0 or area == 0:
                        continue

                    expected_area = np.pi * (pr * pr)
                    if (area / max(1.0, expected_area)) > 1.95:
                        continue  # Connected to larger square pad / copper pour / bed

                    circularity = (4 * np.pi * area) / (perimeter * perimeter)
                    if circularity < 0.72:
                        continue

                    _, _, bw, bh = cv2.boundingRect(hull)
                    if (min(bw, bh) / max(1, max(bw, bh))) < 0.72:
                        continue

                    (fx_hull, fy_hull), fr_hull = cv2.minEnclosingCircle(hull)
                    px_geo, py_geo = float(x1 + fx_hull), float(y1 + fy_hull)
                    if np.hypot(px_geo - px, py_geo - py) <= pr * 0.65 and fr_hull >= max(10.0, pr * 0.6):
                        px, py, pr = int(round(px_geo)), int(round(py_geo)), int(round(fr_hull))
                        radius_mm = pr / eff_px_mm

                    dx_px = px_geo - cx if np.hypot(px_geo - px, py_geo - py) <= pr * 0.65 else float(px - cx)
                    dy_px = cy - (py_geo if np.hypot(px_geo - px, py_geo - py) <= pr * 0.65 else float(py))
                    dx_mm = round(dx_px / eff_px_mm, 4)
                    dy_mm = round(dy_px / eff_px_mm, 4)

                    size_score = max(0.0, 1.0 - (abs(radius_mm - exp_radius_mm) / exp_radius_mm) * 2.0)
                    circ_score = max(0.0, min(1.0, (circularity - 0.55) / 0.45))
                    contrast_score = max(0.0, min(1.0, max(0.0, isolation_contrast) / 40.0))
                    prox_score = max(0.0, 1.0 - (np.hypot(dx_mm, dy_mm) / 12.0))
                    conf = round(float(size_score * 0.40 + circ_score * 0.30 + contrast_score * 0.20 + prox_score * 0.10), 3)

                    detected_circles.append({
                        "pixel_x": int(px), "pixel_y": int(py), "radius": int(pr),
                        "offset_dx": dx_mm, "offset_dy": dy_mm,
                        "confidence": conf, "radius_mm": round(radius_mm, 3)
                    })

            if detected_circles:
                lock_decay_frames = 0
                best_candidate = max(detected_circles, key=lambda c: c["confidence"])
                if sticky_best_circle is not None:
                    nearby = [c for c in detected_circles if np.hypot(c["pixel_x"] - sticky_best_circle["pixel_x"],
                                                                     c["pixel_y"] - sticky_best_circle["pixel_y"]) < 60.0]
                    if nearby:
                        local_best = max(nearby, key=lambda c: c["confidence"])
                        current_best = best_candidate if best_candidate["confidence"] > local_best["confidence"] + 0.15 else local_best
                    else:
                        current_best = best_candidate
                else:
                    current_best = best_candidate

                is_locked = current_best["confidence"] >= 0.55
                if sticky_best_circle is not None and np.hypot(current_best["pixel_x"] - sticky_best_circle["pixel_x"],
                                                               current_best["pixel_y"] - sticky_best_circle["pixel_y"]) < 3.0:
                    alpha = 0.85
                    best_circle = {
                        "pixel_x": int(alpha * current_best["pixel_x"] + (1 - alpha) * sticky_best_circle["pixel_x"]),
                        "pixel_y": int(alpha * current_best["pixel_y"] + (1 - alpha) * sticky_best_circle["pixel_y"]),
                        "radius": int(alpha * current_best["radius"] + (1 - alpha) * sticky_best_circle["radius"]),
                        "confidence": current_best["confidence"],
                        "locked": is_locked,
                    }
                    dx_px = best_circle["pixel_x"] - cx
                    dy_px = cy - best_circle["pixel_y"]
                    best_circle["offset_dx"] = round(dx_px / eff_px_mm, 4)
                    best_circle["offset_dy"] = round(dy_px / eff_px_mm, 4)
                else:
                    best_circle = {**current_best, "locked": is_locked}

                sticky_best_circle = best_circle
                offset_dx = best_circle["offset_dx"]
                offset_dy = best_circle["offset_dy"]
                locked_state = is_locked
                conf_state = best_circle["confidence"]
            elif sticky_best_circle is not None and lock_decay_frames < 6:
                lock_decay_frames += 1
                best_circle = sticky_best_circle
                offset_dx = best_circle["offset_dx"]
                offset_dy = best_circle["offset_dy"]
                locked_state = bool(best_circle.get("locked", False))
                conf_state = best_circle.get("confidence", 0.7)
            else:
                sticky_best_circle = None
                lock_decay_frames = 0
                locked_state = False
                conf_state = 0.0

        with state_lock:
            shared_state["circles"]     = detected_circles
            shared_state["best_circle"] = best_circle
            shared_state["offset_dx"]   = offset_dx
            shared_state["offset_dy"]   = offset_dy
            shared_state["locked"]      = locked_state
            shared_state["confidence"]  = conf_state
            shared_state["sharpness"]   = round(sharpness, 2)

        time.sleep(DETECTION_INTERVAL)


# ──────────────────────────────────────────────
# Frame Annotator (draw overlays onto the live frame)
# ──────────────────────────────────────────────
def annotate_frame(frame: np.ndarray) -> np.ndarray:
    """
    Draws crosshair, detected fiducial circles, offset text, and sharpness
    score onto the frame before it is JPEG-encoded for streaming.
    """
    h, w = frame.shape[:2]
    cx, cy = w // 2, h // 2
    out = frame.copy()

    # ── Crosshair ─────────────────────────────────────────────────
    CROSS_COLOR = (0, 220, 255)   # Cyan
    CROSS_LEN   = 40
    CROSS_THICK = 2
    cv2.line(out, (cx - CROSS_LEN, cy), (cx + CROSS_LEN, cy), CROSS_COLOR, CROSS_THICK)
    cv2.line(out, (cx, cy - CROSS_LEN), (cx, cy + CROSS_LEN), CROSS_COLOR, CROSS_THICK)
    # Centre dot
    cv2.circle(out, (cx, cy), 4, CROSS_COLOR, -1)

    with state_lock:
        circles     = shared_state["circles"]
        best_circle = shared_state["best_circle"]
        offset_dx   = shared_state["offset_dx"]
        offset_dy   = shared_state["offset_dy"]
        sharpness   = shared_state["sharpness"]
        detecting   = shared_state["detecting"]
        locked      = shared_state.get("locked", False)
        confidence  = shared_state.get("confidence", 0.0)

    # ── High-Speed Per-Frame Target Lock ──────────────────────────
    if detecting and best_circle is not None:
        last_x = best_circle["pixel_x"]
        last_y = best_circle["pixel_y"]
        pr = best_circle.get("radius", 20)
        gray_frame = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        geo = get_pad_geometric_center(gray_frame, last_x, last_y, pr)
        if geo is not None:
            best_circle = dict(best_circle)
            best_circle["pixel_x"] = int(round(geo[0]))
            best_circle["pixel_y"] = int(round(geo[1]))
            best_circle["radius"]  = int(round(geo[2]))
            eff_px_mm = get_effective_px_per_mm(w)
            offset_dx = round((geo[0] - cx) / eff_px_mm, 4)
            offset_dy = round((cy - geo[1]) / eff_px_mm, 4)
            best_circle["offset_dx"] = offset_dx
            best_circle["offset_dy"] = offset_dy
            with state_lock:
                shared_state["best_circle"] = best_circle
                shared_state["offset_dx"]   = offset_dx
                shared_state["offset_dy"]   = offset_dy

    # ── Detected Circles ──────────────────────────────────────────
    for c in circles:
        px, py, pr = c["pixel_x"], c["pixel_y"], c["radius"]
        is_best = (best_circle is not None and
                   abs(px - best_circle["pixel_x"]) < 5 and abs(py - best_circle["pixel_y"]) < 5)
        if not is_best:
            cv2.circle(out, (px, py), pr, (0, 140, 240), 1)

    # Draw the primary tracking circle with lock brackets
    if best_circle is not None:
        bx, by, br = best_circle["pixel_x"], best_circle["pixel_y"], best_circle["radius"]
        cv2.circle(out, (bx, by), br, (0, 255, 0), 2)
        cv2.circle(out, (bx, by), 3, (0, 255, 0), -1)

        b_len = 10
        pad = 6
        bracket_color = (0, 255, 0) if locked else (0, 220, 255)
        cv2.line(out, (bx - br - pad, by - br - pad), (bx - br - pad + b_len, by - br - pad), bracket_color, 2)
        cv2.line(out, (bx - br - pad, by - br - pad), (bx - br - pad, by - br - pad + b_len), bracket_color, 2)
        cv2.line(out, (bx + br + pad, by - br - pad), (bx + br + pad - b_len, by - br - pad), bracket_color, 2)
        cv2.line(out, (bx + br + pad, by - br - pad), (bx + br + pad, by - br - pad + b_len), bracket_color, 2)
        cv2.line(out, (bx - br - pad, by + br + pad), (bx - br - pad + b_len, by + br + pad), bracket_color, 2)
        cv2.line(out, (bx - br - pad, by + br + pad), (bx - br - pad, by + br + pad - b_len), bracket_color, 2)
        cv2.line(out, (bx + br + pad, by + br + pad), (bx + br + pad - b_len, by + br + pad), bracket_color, 2)
        cv2.line(out, (bx + br + pad, by + br + pad), (bx + br + pad, by + br + pad - b_len), bracket_color, 2)

    # ── Offset HUD ───────────────────────────────────────────────
    if detecting and best_circle:
        lock_txt = f"LOCKED: TARGET ({int(confidence * 100)}%)" if locked else f"TRACKING: TARGET ({int(confidence * 100)}%)"
        hud_txt = [
            lock_txt,
            f"dx: {offset_dx:+.3f} mm",
            f"dy: {offset_dy:+.3f} mm",
        ]
        for i, line in enumerate(hud_txt):
            cv2.putText(out, line, (cx + 12, cy - 10 + i * 20),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.55, (0, 255, 0), 2, cv2.LINE_AA)

    # ── Status Bar ───────────────────────────────────────────────
    bar_y = h - 12
    status = "DETECTING" if detecting else "IDLE"
    status_color = (0, 255, 80) if detecting else (180, 180, 180)
    cv2.putText(out, f"{status}  |  Sharpness: {sharpness:.0f}",
                (10, bar_y), cv2.FONT_HERSHEY_SIMPLEX, 0.5, status_color, 1, cv2.LINE_AA)

    return out

def make_placeholder_frame():
    """Generates a standard 1280x720 dark grey placeholder image with status text."""
    frame = np.zeros((720, 1280, 3), dtype=np.uint8)
    frame[:] = (30, 30, 30) # Dark grey background

    # Title text
    font = cv2.FONT_HERSHEY_SIMPLEX
    title_text = "CAMERA FEED OFFLINE"
    title_sz = cv2.getTextSize(title_text, font, 1.2, 3)[0]
    tx = (1280 - title_sz[0]) // 2
    ty = (720 + title_sz[1]) // 2 - 20
    cv2.putText(frame, title_text, (tx, ty), font, 1.2, (80, 80, 240), 3, cv2.LINE_AA)

    # Subtitle text — show which indices were tried
    with state_lock:
        tried = shared_state.get("tried_indices", [])
    if tried:
        indices_str = ", ".join(str(i) for i in tried)
        sub_text = f"Tried camera indices: {indices_str}. Check USB connection."
    else:
        sub_text = "Waiting for camera... Check USB connection."
    sub_sz = cv2.getTextSize(sub_text, font, 0.65, 1)[0]
    sx = (1280 - sub_sz[0]) // 2
    sy = ty + 45
    cv2.putText(frame, sub_text, (sx, sy), font, 0.65, (120, 120, 120), 1, cv2.LINE_AA)

    # Hint text
    hint_text = "If camera is connected, set CAMERA_INDEX in python-vision/server.py"
    hint_sz = cv2.getTextSize(hint_text, font, 0.5, 1)[0]
    hx = (1280 - hint_sz[0]) // 2
    hy = sy + 32
    cv2.putText(frame, hint_text, (hx, hy), font, 0.5, (80, 80, 80), 1, cv2.LINE_AA)

    return frame

def generate_mjpeg():
    """
    Generator function that yields annotated JPEG frames in MJPEG multipart format.
    Crash-proof: any single bad frame is skipped rather than killing the whole stream.
    """
    encode_params = [cv2.IMWRITE_JPEG_QUALITY, MJPEG_QUALITY]
    FRAME_DELAY = 1.0 / 30  # Cap at 30fps to prevent CPU spikes
    placeholder_frame = make_placeholder_frame()

    while True:
        frame_start = time.time()
        try:
            frame = get_frame()
            if frame is None:
                # Instead of silently looping and freezing the UI image tag,
                # yield a clean placeholder frame to maintain the aspect ratio.
                ret, jpeg = cv2.imencode(".jpg", placeholder_frame, encode_params)
                if ret and jpeg is not None:
                    yield (
                        b"--frame\r\n"
                        b"Content-Type: image/jpeg\r\n\r\n" +
                        jpeg.tobytes() +
                        b"\r\n"
                    )
                time.sleep(0.066) # slower refresh for placeholder to save CPU
                continue

            annotated = annotate_frame(frame)
            ret, jpeg = cv2.imencode(".jpg", annotated, encode_params)
            if not ret or jpeg is None:
                time.sleep(0.033)
                continue

            yield (
                b"--frame\r\n"
                b"Content-Type: image/jpeg\r\n\r\n" +
                jpeg.tobytes() +
                b"\r\n"
            )
        except Exception as e:
            # Log but DO NOT break — skip this frame and keep streaming
            print(f"[Stream] Frame error (skipped): {e}")
            time.sleep(0.033)
            continue

        # Maintain frame rate cap
        elapsed = time.time() - frame_start
        sleep_time = FRAME_DELAY - elapsed
        if sleep_time > 0:
            time.sleep(sleep_time)


# ──────────────────────────────────────────────
# Camera thread restart (called after config change)
# ──────────────────────────────────────────────
def restart_camera_thread():
    """Stop the current camera thread and launch a fresh one using the updated CAMERA_INDEX / resolution."""
    global camera_thread_ref
    camera_stop_event.set()
    if camera_thread_ref and camera_thread_ref.is_alive():
        camera_thread_ref.join(timeout=3.0)
    with frame_lock:
        pass  # drain any pending frame (not strictly needed, but keeps the lock clean)
    camera_stop_event.clear()
    t = threading.Thread(target=camera_loop, daemon=True)
    t.start()
    camera_thread_ref = t
    print("[Camera] Camera thread restarted.")


# ──────────────────────────────────────────────
# FastAPI App
# ──────────────────────────────────────────────
from contextlib import asynccontextmanager

@asynccontextmanager
async def lifespan(app):
    global camera_thread_ref
    cam_thread    = threading.Thread(target=camera_loop,  daemon=True)
    vision_thread = threading.Thread(target=vision_loop,  daemon=True)
    cam_thread.start()
    vision_thread.start()
    camera_thread_ref = cam_thread
    print("[Vision] Server ready — stream at http://localhost:8000/video_feed")
    yield
    global camera_thread_running
    camera_thread_running = False

app = FastAPI(title="Glue Dispenser Vision Server", lifespan=lifespan)

# Allow requests from the Electron/Vite dev server on localhost
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],   # Electron file:// and http://localhost:5173
    allow_methods=["*"],
    allow_headers=["*"],
)

# ── Models ────────────────────────────────────────────────────────
class VisionData(BaseModel):
    offset_dx: float
    offset_dy: float
    radius: float

class PadQuery(BaseModel):
    width_mm: float
    height_mm: float

# ── Routes ────────────────────────────────────────────────────────

@app.get("/video_feed")
def video_feed():
    """MJPEG stream endpoint — point <img src="http://localhost:8000/video_feed" /> at this."""
    return StreamingResponse(
        generate_mjpeg(),
        media_type="multipart/x-mixed-replace; boundary=frame"
    )


@app.get("/api/status")
def api_status():
    """Health check — React polls this to know the server is alive."""
    with state_lock:
        return JSONResponse({"ok": shared_state["camera_ok"], "frames": shared_state["frame_count"]})


@app.post("/api/start_detect")
def api_start_detect():
    """Tell Python to start running the Hough circle detection loop."""
    with state_lock:
        shared_state["detecting"] = True
    print("[Vision] Detection STARTED")
    return {"detecting": True}


@app.post("/api/stop_detect")
def api_stop_detect():
    """Stop fiducial detection (don't waste CPU during free-running dispensing)."""
    with state_lock:
        shared_state["detecting"] = False
        shared_state["circles"]   = []
        shared_state["best_circle"] = None
        shared_state["offset_dx"] = 0.0
        shared_state["offset_dy"] = 0.0
    print("[Vision] Detection STOPPED")
    return {"detecting": False}


@app.get("/api/vision_data")
def api_vision_data():
    """
    Returns the latest detection result in one JSON payload.
    React polls this after triggering a detection to get the offset to jog.
    """
    with state_lock:
        return JSONResponse({
            "detecting":   shared_state["detecting"],
            "offset_dx":   shared_state["offset_dx"],   # mm to move X to centre fiducial
            "offset_dy":   shared_state["offset_dy"],   # mm to move Y to centre fiducial
            "sharpness":   shared_state["sharpness"],
            "circles":     shared_state["circles"],
            "best_circle": shared_state["best_circle"],
            "camera_ok":   shared_state["camera_ok"],
        })


@app.get("/api/snap_offset")
def api_snap_offset():
    """
    Subpixel-accurate fiducial centre offset using a FRESH camera frame.
    Unlike /api/vision_data (which is polled/cached), this grabs the newest frame
    right now, crops a tight ROI around the already-detected circle, and computes
    the brightness centroid via Otsu thresholding — more accurate than HoughCircles
    integer rounding. One call → one precise jog → crosshair lands on centre.
    """
    with state_lock:
        bc = shared_state["best_circle"]
    if bc is None:
        return JSONResponse({"found": False, "error": "no_detection"})

    frame = get_frame()
    if frame is None:
        return JSONResponse({"found": False, "error": "no_frame"})

    h, w = frame.shape[:2]
    cx_frame, cy_frame = w // 2, h // 2

    px, py, pr = bc["pixel_x"], bc["pixel_y"], bc["radius"]

    # Tight ROI centred on the detected circle — keeps Otsu's threshold clean
    margin = pr + 10
    x1 = max(0, px - margin)
    y1 = max(0, py - margin)
    x2 = min(w, px + margin)
    y2 = min(h, py + margin)

    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    roi  = gray[y1:y2, x1:x2]
    if roi.size == 0:
        return JSONResponse({"found": False, "error": "empty_roi"})

    # Otsu isolates the bright copper pad from dark solder mask
    blurred_roi = cv2.GaussianBlur(roi, (3, 3), 0)
    _, thresh = cv2.threshold(blurred_roi, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)

    # Brightness centroid — subpixel-accurate centre of the copper region
    M = cv2.moments(thresh)
    if M["m00"] == 0:
        return JSONResponse({"found": False, "error": "empty_moments"})

    centroid_x = x1 + M["m10"] / M["m00"]   # back to full-frame coordinates
    centroid_y = y1 + M["m01"] / M["m00"]

    dx_mm = round((centroid_x - cx_frame) / PX_PER_MM, 4)
    dy_mm = round((cy_frame - centroid_y) / PX_PER_MM, 4)  # invert Y: screen-down → machine-up

    return JSONResponse({
        "found": True,
        "offset_dx": dx_mm,
        "offset_dy": dy_mm,
    })


@app.post("/api/find_pad")
async def find_pad(query: PadQuery):
    frame = get_frame()
    if frame is None:
        return {"found": False, "error": "Camera offline"}
    
    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    blurred = cv2.GaussianBlur(gray, (5, 5), 0)
    
    # Pads are bright metallic rectangles on a dark green board
    # Otsu's method perfectly separates the two distinct colors
    _, thresh = cv2.threshold(blurred, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    
    contours, _ = cv2.findContours(thresh, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    
    expected_w_px = query.width_mm * PX_PER_MM
    expected_h_px = query.height_mm * PX_PER_MM
    expected_area = expected_w_px * expected_h_px
    
    cx, cy = FRAME_WIDTH // 2, FRAME_HEIGHT // 2
    
    best_cnt = None
    min_dist = float('inf')
    best_cx = 0
    best_cy = 0
    
    for cnt in contours:
        area = cv2.contourArea(cnt)
        if expected_area > 0:
            # Allow 30% to 300% area match (solder mask layers and varying lighting change apparent sizes)
            if area < expected_area * 0.3 or area > expected_area * 3.0:
                continue
                
        M = cv2.moments(cnt)
        if M["m00"] == 0: continue
        cx_cnt = int(M["m10"] / M["m00"])
        cy_cnt = int(M["m01"] / M["m00"])
        
        # The pad must be somewhat near the center (e.g., within 5mm) to avoid snapping to neighboring pads
        dist = np.hypot(cx_cnt - cx, cy_cnt - cy)
        if dist > (5.0 * PX_PER_MM):
            continue
            
        if dist < min_dist:
            min_dist = dist
            best_cnt = cnt
            best_cx = cx_cnt
            best_cy = cy_cnt
            
    if best_cnt is not None:
        dx_px = best_cx - cx
        dy_px = cy - best_cy
        return {
            "found": True,
            "offset_dx": round(dx_px / PX_PER_MM, 4),
            "offset_dy": round(dy_px / PX_PER_MM, 4)
        }
        
    return {"found": False}


@app.get("/api/check_glue_dot")
def api_check_glue_dot():
    """
    Detect whether a glue dot is present at the camera crosshair centre.
    Called by the dispense loop after each pad to verify the dot was deposited.
    Strategy: glue dots appear as a raised shiny blob — brighter than the board
    and roughly circular. We compare a tight centre ROI against the board baseline
    using Otsu thresholding, then check blob size and circularity.
    Returns: { found, confidence, area_mm2, diameter_mm }
    """
    frame = get_frame()
    if frame is None:
        return JSONResponse({"found": False, "error": "no_frame"})

    h, w = frame.shape[:2]
    cx, cy = w // 2, h // 2

    # Crop a 12mm square region centred on crosshair — generous enough to catch
    # any glue dot within the pad area regardless of minor placement error
    search_radius_px = int(6.0 * PX_PER_MM)
    x1 = max(0, cx - search_radius_px)
    y1 = max(0, cy - search_radius_px)
    x2 = min(w, cx + search_radius_px)
    y2 = min(h, cy + search_radius_px)

    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    roi = gray[y1:y2, x1:x2]
    if roi.size == 0:
        return JSONResponse({"found": False, "error": "empty_roi"})

    # Otsu's threshold: separates glue dot (bright reflective blob) from board background
    blurred = cv2.GaussianBlur(roi, (5, 5), 0)
    _, thresh = cv2.threshold(blurred, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)

    contours, _ = cv2.findContours(thresh, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not contours:
        return JSONResponse({"found": False, "confidence": 0.0, "area_mm2": 0.0, "diameter_mm": 0.0})

    # Find the largest blob near the crosshair centre (within 3mm)
    roi_cx = x2 - x1  # roi centre in roi coords
    roi_cy = y2 - y1
    max_search_px = int(3.0 * PX_PER_MM)

    best = None
    best_area = 0
    for cnt in contours:
        area = cv2.contourArea(cnt)
        if area < 50:  # discard noise
            continue
        M = cv2.moments(cnt)
        if M["m00"] == 0:
            continue
        cx_cnt = int(M["m10"] / M["m00"])
        cy_cnt = int(M["m01"] / M["m00"])
        dist = np.hypot(cx_cnt - roi_cx // 2, cy_cnt - roi_cy // 2)
        if dist > max_search_px:
            continue
        if area > best_area:
            best_area = area
            best = cnt

    if best is None:
        return JSONResponse({"found": False, "confidence": 0.0, "area_mm2": 0.0, "diameter_mm": 0.0})

    # Circularity check — glue dots are roughly round
    perimeter = cv2.arcLength(best, True)
    circularity = (4 * np.pi * best_area / (perimeter * perimeter)) if perimeter > 0 else 0

    area_mm2 = round(best_area / (PX_PER_MM ** 2), 4)
    diameter_mm = round(2 * np.sqrt(best_area / np.pi) / PX_PER_MM, 3)

    # Confidence: blend circularity and size reasonableness (0.1–10 mm² is normal for a glue dot)
    size_score = min(1.0, area_mm2 / 0.5) if area_mm2 < 10 else max(0.0, 1.0 - (area_mm2 - 10) / 10)
    confidence = round((circularity * 0.5 + size_score * 0.5), 3)

    found = circularity > 0.3 and area_mm2 > 0.05

    return JSONResponse({
        "found": found,
        "confidence": confidence,
        "area_mm2": area_mm2,
        "diameter_mm": diameter_mm,
        "circularity": round(circularity, 3),
    })


@app.post("/api/set_px_per_mm/{value}")
def api_set_px_per_mm(value: float):
    """Allow React to update the px/mm calibration value at runtime."""
    global PX_PER_MM
    PX_PER_MM = value
    print(f"[Vision] px/mm updated to {PX_PER_MM}")
    return {"px_per_mm": PX_PER_MM}


# ──────────────────────────────────────────────
# Camera index + resolution config endpoints
# ──────────────────────────────────────────────

class CameraConfigModel(BaseModel):
    index:  int = None   # 0–9 (camera device index)
    width:  int = None   # e.g. 640, 1280, 1920
    height: int = None   # e.g. 480, 720, 1080

@app.get("/api/camera/config")
def api_get_camera_config():
    """Return current camera index and resolution."""
    return JSONResponse({
        "index":  CAMERA_INDEX,
        "width":  FRAME_WIDTH,
        "height": FRAME_HEIGHT,
    })

@app.post("/api/camera/config")
def api_set_camera_config(cfg: CameraConfigModel):
    """Update camera index and/or resolution, persist to camera_config.json, restart camera."""
    global CAMERA_INDEX, FRAME_WIDTH, FRAME_HEIGHT
    if cfg.index  is not None: CAMERA_INDEX = max(0, min(9, cfg.index))
    if cfg.width  is not None: FRAME_WIDTH  = cfg.width
    if cfg.height is not None: FRAME_HEIGHT = cfg.height
    with open(CAMERA_CONFIG_FILE, "w") as f:
        json.dump({"index": CAMERA_INDEX, "width": FRAME_WIDTH, "height": FRAME_HEIGHT}, f)
    print(f"[Camera] Config updated: index={CAMERA_INDEX} {FRAME_WIDTH}x{FRAME_HEIGHT}")
    restart_camera_thread()
    return JSONResponse({"ok": True, "index": CAMERA_INDEX, "width": FRAME_WIDTH, "height": FRAME_HEIGHT})


# ──────────────────────────────────────────────
# Lens distortion calibration endpoints
# ──────────────────────────────────────────────

@app.post("/api/calibration/capture")
def api_calibration_capture():
    """
    Save the current camera frame as a calibration image.
    The caller should show a printed 9×6 chessboard to the camera, move it to
    different positions/angles, then POST here once per position.
    OpenCV will try to locate the inner corners — the frame is only accepted if
    the full pattern is found.
    """
    frame = get_frame()
    if frame is None:
        return JSONResponse({"ok": False, "error": "no_frame"})

    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    ret, corners = cv2.findChessboardCorners(gray, CHESSBOARD_SIZE, None)
    if not ret:
        return JSONResponse({"ok": False, "error": "chessboard_not_found", "captures": calib_state["captures"]})

    os.makedirs(CALIBRATION_DIR, exist_ok=True)
    idx = calib_state["captures"] + 1
    path = os.path.join(CALIBRATION_DIR, f"calib_{idx:03d}.jpg")
    cv2.imwrite(path, frame)
    with calib_lock:
        calib_state["captures"] = idx
    print(f"[Calibration] Captured frame {idx}: {path}")
    return JSONResponse({"ok": True, "captures": idx, "path": path})


@app.post("/api/calibration/compute")
def api_calibration_compute():
    """
    Run full OpenCV camera calibration using all previously captured frames.
    Requires ≥10 frames for a reliable result.  Saves the calibration matrix
    to lens_calibration.json and activates undistortion immediately.
    """
    if not os.path.exists(CALIBRATION_DIR):
        return JSONResponse({"ok": False, "error": "no_frames_captured"})

    image_files = sorted(f for f in os.listdir(CALIBRATION_DIR) if f.endswith(".jpg"))
    if len(image_files) < 6:
        return JSONResponse({"ok": False, "error": f"need ≥6 frames, have {len(image_files)}"})

    obj_points = []  # 3D points in real-world space
    img_points = []  # 2D points in image plane
    objp = np.zeros((CHESSBOARD_SIZE[0] * CHESSBOARD_SIZE[1], 3), np.float32)
    objp[:, :2] = np.mgrid[0:CHESSBOARD_SIZE[0], 0:CHESSBOARD_SIZE[1]].T.reshape(-1, 2)

    criteria = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 30, 0.001)
    accepted = 0

    for fname in image_files:
        img = cv2.imread(os.path.join(CALIBRATION_DIR, fname))
        if img is None:
            continue
        gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
        ret, corners = cv2.findChessboardCorners(gray, CHESSBOARD_SIZE, None)
        if not ret:
            continue
        corners2 = cv2.cornerSubPix(gray, corners, (11, 11), (-1, -1), criteria)
        obj_points.append(objp)
        img_points.append(corners2)
        accepted += 1

    if accepted < 6:
        return JSONResponse({"ok": False, "error": f"only {accepted} usable frames after re-detection"})

    h, w = img.shape[:2]
    rms, mtx, dist, _, _ = cv2.calibrateCamera(obj_points, img_points, (w, h), None, None)

    # Persist to disk
    data = {
        "camera_matrix": mtx.tolist(),
        "dist_coeffs":   dist.tolist(),
        "rms_error":     round(float(rms), 4),
        "captures":      accepted,
    }
    with open(CALIBRATION_FILE, "w") as f:
        json.dump(data, f)

    with calib_lock:
        calib_state["camera_matrix"] = mtx
        calib_state["dist_coeffs"]   = dist
        calib_state["calibrated"]    = True
        calib_state["rms_error"]     = data["rms_error"]
        calib_state["captures"]      = accepted

    print(f"[Calibration] Computed from {accepted} frames. RMS={rms:.4f}. Saved to {CALIBRATION_FILE}")
    return JSONResponse({"ok": True, "rms_error": data["rms_error"], "frames_used": accepted})


@app.get("/api/calibration/status")
def api_calibration_status():
    """Return current calibration state (calibrated, rms_error, captures)."""
    with calib_lock:
        return JSONResponse({
            "calibrated": calib_state["calibrated"],
            "rms_error":  calib_state["rms_error"],
            "captures":   calib_state["captures"],
        })


@app.post("/api/calibration/reset")
def api_calibration_reset():
    """Clear saved calibration data and captured frames."""
    import shutil
    if os.path.exists(CALIBRATION_DIR):
        shutil.rmtree(CALIBRATION_DIR)
    if os.path.exists(CALIBRATION_FILE):
        os.remove(CALIBRATION_FILE)
    with calib_lock:
        calib_state["calibrated"]    = False
        calib_state["camera_matrix"] = None
        calib_state["dist_coeffs"]   = None
        calib_state["captures"]      = 0
        calib_state["rms_error"]     = None
    print("[Calibration] Reset — all calibration data cleared.")
    return JSONResponse({"ok": True})


@app.get("/api/check_board_present")
def api_check_board_present():
    """
    Snap the current camera frame and decide whether a PCB is likely present.

    Method: compare the std-dev of pixel intensities in the centre region of
    the frame against a threshold.  An empty, uniform machine bed has low
    std-dev (< ~18).  A PCB with copper traces, solder mask and pads produces
    high contrast → high std-dev (> ~28).

    Returns:
        present   : bool   – best guess
        confidence: float  – 0-1 (higher = more certain)
        std_dev   : float  – raw grayscale std-dev of the centre crop
        reason    : str    – human-readable explanation
    """
    frame = get_frame()
    if frame is None:
        return JSONResponse({
            "present": False, "confidence": 0.0,
            "std_dev": 0.0, "reason": "Camera not available"
        })

    h, w = frame.shape[:2]
    # Analyse only the centre 60% of the frame to ignore rig borders
    x1, y1 = int(w * 0.2), int(h * 0.2)
    x2, y2 = int(w * 0.8), int(h * 0.8)
    crop = cv2.cvtColor(frame[y1:y2, x1:x2], cv2.COLOR_BGR2GRAY)

    std_dev   = float(np.std(crop))
    mean_val  = float(np.mean(crop))

    # Thresholds tuned for typical FR4 PCB under white-light / ring-light
    EMPTY_MAX = 18.0   # below this → almost certainly empty bed
    BOARD_MIN = 28.0   # above this → PCB almost certainly present

    if std_dev >= BOARD_MIN:
        present    = True
        confidence = min(1.0, (std_dev - BOARD_MIN) / 20.0 + 0.75)
        reason     = f"High contrast detected (σ={std_dev:.1f}) — board likely present"
    elif std_dev <= EMPTY_MAX:
        present    = False
        confidence = min(1.0, (EMPTY_MAX - std_dev) / 10.0 + 0.6)
        reason     = f"Low contrast (σ={std_dev:.1f}, mean={mean_val:.0f}) — bed appears empty"
    else:
        present    = std_dev >= (EMPTY_MAX + BOARD_MIN) / 2
        confidence = 0.4
        reason     = f"Ambiguous (σ={std_dev:.1f}) — check camera position or lighting"

    return JSONResponse({
        "present":    present,
        "confidence": round(confidence, 2),
        "std_dev":    round(std_dev, 2),
        "reason":     reason,
    })


# ──────────────────────────────────────────────────────────────────────────────
# Option A: Camera exposure / gain / brightness control
#   Sliders in CameraPanel.jsx call these endpoints to adjust how the camera
#   sees the PCB without needing any additional hardware.
#   This directly improves fiducial detection under varying ambient lighting.
# ──────────────────────────────────────────────────────────────────────────────

class CameraSettingsModel(BaseModel):
    auto_exposure: bool  = None   # True = let camera auto-expose, False = manual
    exposure:      float = None   # Manual exposure (DirectShow log scale: -13 to -1)
    gain:          float = None   # Sensor gain 0–255
    brightness:    float = None   # Image brightness 0–255

@app.post("/api/camera/settings")
def api_set_camera_settings(s: CameraSettingsModel):
    """Apply exposure / gain / brightness to the live camera capture object."""
    if camera_cap is None:
        return JSONResponse({"ok": False, "error": "Camera not running"}, status_code=503)

    if s.auto_exposure is not None:
        # DirectShow: 0.75 = auto, 0.25 = manual
        camera_cap.set(cv2.CAP_PROP_AUTO_EXPOSURE, 0.75 if s.auto_exposure else 0.25)

    if s.exposure is not None and not (s.auto_exposure is True):
        camera_cap.set(cv2.CAP_PROP_EXPOSURE, s.exposure)

    if s.gain is not None:
        camera_cap.set(cv2.CAP_PROP_GAIN, s.gain)

    if s.brightness is not None:
        camera_cap.set(cv2.CAP_PROP_BRIGHTNESS, s.brightness)

    return JSONResponse({"ok": True})


@app.get("/api/camera/settings")
def api_get_camera_settings():
    """Read current camera property values."""
    if camera_cap is None:
        return JSONResponse({"ok": False, "error": "Camera not running"}, status_code=503)

    return JSONResponse({
        "ok":           True,
        "auto_exposure": camera_cap.get(cv2.CAP_PROP_AUTO_EXPOSURE),
        "exposure":      camera_cap.get(cv2.CAP_PROP_EXPOSURE),
        "gain":          camera_cap.get(cv2.CAP_PROP_GAIN),
        "brightness":    camera_cap.get(cv2.CAP_PROP_BRIGHTNESS),
    })


# ──────────────────────────────────────────────
# Startup: launch background threads
# ──────────────────────────────────────────────

# ──────────────────────────────────────────────
# Entry point
# ──────────────────────────────────────────────
if __name__ == "__main__":
    import uvicorn
    uvicorn.run("server:app", host="0.0.0.0", port=8000, reload=False)
