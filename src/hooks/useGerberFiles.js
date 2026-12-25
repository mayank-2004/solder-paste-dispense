import { useState } from "react";
import JSZip from "jszip";
import { identifyLayers } from "../lib/gerber/identifyLayers.js";
import { stackupToSvg } from "../lib/gerber/stackupToSvg.js";
import { extractPadsMm, extractPadsWithPanel } from "../lib/gerber/extractPads.js";
import { analyzeFiducialsWithRails, inferPanelGridFromFiducials } from "../lib/gerber/fiducialDetection.js";
import { detectPcbOrigins } from "../lib/gerber/originDetection.js";
import { extractBoardOutline } from "../lib/gerber/boardOutline.js";
import { LayerDataExtractor } from "../lib/gerber/layerDataExtractor.js";

function padCenter(p) {
  if (typeof p.x === "number" && typeof p.y === "number") return p;
  return { ...p, x: 0, y: 0 };
}

function processPads(points) {
  return points.map((pad, idx) => ({
    ...pad,
    x: pad.x,
    y: pad.y,
    id: pad.componentIdentifier || `P${idx + 1}`,
    width: pad.width || 1,
    height: pad.height || 1,
    centerValid: typeof pad.x === "number",
    centerMethod: typeof pad.x === "number" ? 'gerber_flash_center' : 'fallback',
    originalPad: pad,
  }));
}

export function useGerberFiles() {
  const [layers, setLayers] = useState([]);
  const [side, setSide] = useState("top");
  const [svg, setSvg] = useState("");
  const [pads, setPads] = useState([]);
  const [pasteIdx, setPasteIdx] = useState(null);
  const [boardOutline, setBoardOutline] = useState(null);
  const [layerData, setLayerData] = useState({});

  const rebuild = async (nextLayers, s) => {
    const ssvg = await stackupToSvg(nextLayers, s);
    setSvg(ssvg);
    return ssvg;
  };

  const toggleLayer = async (idx, currentLayers, currentSide) => {
    const next = currentLayers.map((l, i) => (i === idx ? { ...l, enabled: !l.enabled } : l));
    setLayers(next);
    await rebuild(next, currentSide);
    return next;
  };

  const changeSide = async (s, currentLayers, skipPadSwitch = false) => {
    setSide(s);
    let newPads = null;
    let newPasteIdx = null;
    if (!skipPadSwitch) {
      const idx = currentLayers.findIndex(x => x.type === "solderpaste" && x.side === s);
      if (idx >= 0) {
        newPasteIdx = idx;
        newPads = processPads(extractPadsMm(currentLayers[idx].text).map(padCenter));
        setPasteIdx(idx);
        setPads(newPads);
      } else {
        setPasteIdx(null);
        setPads([]);
      }
    }
    await rebuild(currentLayers, s);
    return { newPads, newPasteIdx };
  };

  // Parses files and returns structured data; callers distribute to their own state setters.
  const parseFiles = async (fileList) => {
    const files = Array.from(fileList || []);
    const zips = files.filter(f => /\.zip$/i.test(f.name));
    let expanded = files.filter(f => !/\.zip$/i.test(f.name));
    for (const zipFile of zips) {
      const zip = await JSZip.loadAsync(zipFile);
      for (const ent of Object.values(zip.files).filter(f => !f.dir)) {
        expanded.push(new File([await ent.async("text")], ent.name, { type: "text/plain" }));
      }
    }

    const read = await Promise.all(expanded.map(async f => ({ name: f.name, text: await f.text() })));
    const ls = identifyLayers(read);
    const extractedData = LayerDataExtractor.extractLayerData(ls);

    let detectedPanelGrid = null;
    let parsedPads = [];
    let parsedPasteIdx = null;
    let parsedSide = "top";

    let pi = ls.findIndex(x => x.type === "solderpaste" && x.side === "top");
    if (pi < 0) pi = ls.findIndex(x => x.type === "solderpaste");
    if (pi >= 0) {
      parsedPasteIdx = pi;
      const { pads: basePads, panel: panelGrid } = extractPadsWithPanel(ls[pi].text);
      detectedPanelGrid = panelGrid;
      parsedPads = processPads(basePads.map(padCenter));
      parsedSide = ls[pi].side === 'bottom' ? 'bottom' : 'top';
    }

    let { localFiducials: detectedFiducials, railFiducials: detectedRailFiducials } = analyzeFiducialsWithRails(ls);

    // If Gerber was exported as a flat panel (no %SR commands), infer the grid from repeating fiducials
    if (!detectedPanelGrid && detectedFiducials.length >= 4) {
      const inferred = inferPanelGridFromFiducials(detectedFiducials);
      if (inferred) {
        detectedPanelGrid = inferred.panelGrid;
        detectedFiducials = inferred.baseFiducials;
        console.log(`✅ Inferred ${detectedPanelGrid.dimX}×${detectedPanelGrid.dimY} panel grid from fiducials (stepX=${detectedPanelGrid.stepX}mm, stepY=${detectedPanelGrid.stepY}mm, ${detectedFiducials.length} fiducials/board)`);
      }
    }

    const unrecognized = read.filter(r => !ls.some(l => l.filename === r.name));
    if (unrecognized.length > 0) console.warn('Unrecognized files (skipped):', unrecognized.map(r => r.name));
    if (detectedFiducials.length > 0) {
      // console.log(`%c✅ FIDUCIALS FOUND: ${detectedFiducials.length}`, 'color:#4ade80;font-weight:bold');
    } else {
      console.warn('❌ NO FIDUCIALS DETECTED');
    }

    let parsedOutline = null;
    const outlineLayer = ls.find(l =>
      l.filename.toLowerCase().includes('outline') || l.filename.toLowerCase().includes('edge')
    );
    if (outlineLayer) {
      parsedOutline = extractBoardOutline(outlineLayer.text) || null;
      if (parsedOutline) console.log(`PCB Board Size: ${parsedOutline.width}mm x ${parsedOutline.height}mm`);
    }

    // Filter out non-component pads located on the left/right panel breakaway side rails.
    // On panelized Gerbers, rail fiducials (R1, R2, ...) mark the inner edge of each side rail;
    // any solder-paste aperture in the outer strip beyond a rail fiducial is a rail artifact, not a board pad.
    if (detectedPanelGrid && detectedRailFiducials.length >= 2 && parsedPads.length > 0) {
      const pMinX = parsedOutline ? parsedOutline.minX : Math.min(...parsedPads.map(p => p.x));
      const pMaxX = parsedOutline ? (parsedOutline.maxX ?? (parsedOutline.minX + parsedOutline.width)) : Math.max(...parsedPads.map(p => p.x));
      const midX = (pMinX + pMaxX) / 2;
      const edgeBand = Math.min(20, (pMaxX - pMinX) * 0.2);

      const leftRails = detectedRailFiducials.filter(r => r.x < midX && (r.x - pMinX) <= edgeBand);
      const rightRails = detectedRailFiducials.filter(r => r.x > midX && (pMaxX - r.x) <= edgeBand);

      const leftCutoff = leftRails.length > 0 ? Math.max(...leftRails.map(r => r.x)) + 1.5 : null;
      const rightCutoff = rightRails.length > 0 ? Math.min(...rightRails.map(r => r.x)) - 1.5 : null;

      if (leftCutoff !== null || rightCutoff !== null) {
        const skipped = [];
        parsedPads = parsedPads.filter(p => {
          const onLeftRail = leftCutoff !== null && p.x <= leftCutoff;
          const onRightRail = rightCutoff !== null && p.x >= rightCutoff;
          if (onLeftRail || onRightRail) {
            skipped.push(`(${p.x.toFixed(2)}, ${p.y.toFixed(2)})`);
            return false;
          }
          return true;
        });
        if (skipped.length > 0) {
          console.log(`✅ Skipped ${skipped.length} panel rail side pad(s): ${skipped.join(', ')}`);
        }
      }
    }

    const origins = detectPcbOrigins(ls);

    // Commit local state
    setLayers(ls);
    setLayerData(extractedData);
    setPads(parsedPads);
    setPasteIdx(parsedPasteIdx);
    setBoardOutline(parsedOutline);
    setSide(parsedSide);
    await rebuild(ls, parsedSide);

    return {
      layers: ls,
      layerData: extractedData,
      pads: parsedPads,
      pasteIdx: parsedPasteIdx,
      boardOutline: parsedOutline,
      side: parsedSide,
      detectedFiducials,
      detectedRailFiducials,
      detectedPanelGrid,
      origins,
    };
  };

  return {
    layers, setLayers,
    side, setSide,
    svg,
    pads, setPads,
    pasteIdx, setPasteIdx,
    boardOutline, setBoardOutline,
    layerData,
    rebuild,
    toggleLayer,
    changeSide,
    parseFiles,
  };
}
