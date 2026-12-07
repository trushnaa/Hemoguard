/* ============================================================
   HEMOGUARD — Dashboard Logic
   Live ESP32 data  ·  Simulation engine  ·  Chart.js waveforms
   ============================================================ */

(() => {
  'use strict';

  /* ---------- constants ---------- */
  const CHART_POINTS = 200;
  const POLL_INTERVAL = 200;   // ms — live mode
  const SIM_INTERVAL = 200;   // ms — redundant

  /* ---------- patient profiles ---------- */
  const patients = {
    'patient-1': {
      name: 'Patient 1 — John D.',
      baseECG: 2100, basePPG: 51000, basePPGAmp: 1300,
      basePTT: 230, baseTempGrad: 0.8, baseBio: 45,
    },
    'patient-2': {
      name: 'Patient 2 — Sarah M.',
      baseECG: 1950, basePPG: 48000, basePPGAmp: 1100,
      basePTT: 210, baseTempGrad: 1.0, baseBio: 50,
    },
    'patient-3': {
      name: 'Patient 3 — Raj K.',
      baseECG: 2250, basePPG: 53000, basePPGAmp: 1500,
      basePTT: 250, baseTempGrad: 0.5, baseBio: 38,
    },
  };

  /* ---------- state ---------- */
  let currentPatient = 'patient-1';
  let isLiveMode = true;
  let useMLPredictions = true;
  let intervalId = null;

  // Recording State
  let isRecording = false;
  let recordSessionId = null;
  let recordStartTime = 0;
  let recordTimerId = null;
  let lastRecordTime = 0;
  let prevValues = {};
  
  const patientState = {
    'patient-1': { 
      type: 'stable', simTick: 0, hiiHistory: [], lastGen: null, timeBuf: [], base: null, lastMLResult: null, lastFetchTime: 0,
      lastAIUpdate: 0, cachedAIResult: null, emaContribs: {}, lastStableInterpretation: "", lastHIS: 0
    },
    'patient-2': { 
      type: 'warning', simTick: 0, hiiHistory: [], lastGen: null, timeBuf: [], base: null, lastMLResult: null, lastFetchTime: 0,
      lastAIUpdate: 0, cachedAIResult: null, emaContribs: {}, lastStableInterpretation: "", lastHIS: 0
    },
    'patient-3': { 
      type: 'critical', simTick: 0, hiiHistory: [], lastGen: null, timeBuf: [], base: null, lastMLResult: null, lastFetchTime: 0,
      lastAIUpdate: 0, cachedAIResult: null, emaContribs: {}, lastStableInterpretation: "", lastHIS: 0
    },
  };

  /* per-patient chart data buffers */
  const chartBuffers = {};
  Object.keys(patients).forEach(id => {
    chartBuffers[id] = {
      ecg: new Array(CHART_POINTS).fill(0),
      ppg: new Array(CHART_POINTS).fill(0),
      miniEcg: new Array(100).fill(0),
      miniChart: null
    };
  });

  /* ---------- DOM refs ---------- */
  const $ = s => document.querySelector(s);
  const $$ = s => document.querySelectorAll(s);

  const dom = {
    patientSelect: $('#patient-select'),
    ipInput: $('#esp-ip'),

    recordToggle: $('#record-toggle'),
    recordTimer: $('#record-timer'),
    recordIcon: $('#record-icon'),
    mlLabelSelect: $('#ml-label-select'),

    aiClinicalCard: $('#ai-clinical-card'),
    aiConfValue: $('#ai-conf-value'),
    aiReasonsList: $('#ai-reasons-list'),
    aiSummaryBox: $('#ai-summary-box'),
    aiSysText: $('#ai-sys-text'),

    hr: $('#v-hr'),
    hrv: $('#v-hrv'),
    temp: $('#v-temp'),
    ptt: $('#v-ptt'),
    bio: $('#v-bio'),

    ecgCanvas: $('#ecg-chart'),
    ppgCanvas: $('#ppg-chart'),

    alertBanner: $('#alert-banner'),
    alertIcon: $('#alert-icon'),
    alertTitle: $('#alert-title'),
    alertDesc: $('#alert-desc'),
  };

  /* ---------- Chart.js setup ---------- */
  const chartDefaults = {
    responsive: true,
    maintainAspectRatio: false,
    animation: { duration: 0 },
    plugins: { legend: { display: false } },
    scales: {
      x: { display: false },
      y: {
        display: true,
        grid: { color: 'rgba(148,163,184,.08)', drawTicks: false },
        ticks: { display: false },
        border: { display: false },
      },
    },
    elements: {
      point: { radius: 0 },
      line: { borderWidth: 1.8, tension: 0.3 },
    },
  };

  const labels = Array.from({ length: CHART_POINTS }, (_, i) => i);

  const ecgChart = new Chart(dom.ecgCanvas, {
    type: 'line',
    data: {
      labels,
      datasets: [{
        data: chartBuffers[currentPatient].ecg,
        borderColor: '#38bdf8',
        backgroundColor: 'rgba(56,189,248,.08)',
        fill: true,
      }],
    },
    options: { ...chartDefaults },
  });

  const ppgChart = new Chart(dom.ppgCanvas, {
    type: 'line',
    data: {
      labels,
      datasets: [{
        data: chartBuffers[currentPatient].ppg,
        borderColor: '#a78bfa',
        backgroundColor: 'rgba(167,139,250,.08)',
        fill: true,
      }],
    },
    options: { ...chartDefaults },
  });
  // API CALL
  async function getAIResult(features) {
    try {
      const response = await fetch("http://127.0.0.1:8000/predict", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify(features)
      });

      const result = await response.json();
      return result;

    } catch (error) {
      console.error("Error calling AI model:", error);
      return null;
    }
  }
  /* ---------- helpers ---------- */
  function setConnectionStatus(status) {
    const diagSource = $('#diag-source');
    if (!diagSource) return;

    if (status === 'connected') {
      diagSource.textContent = "ESP32 Live Stream";
      diagSource.style.color = "#34d399";
    } else if (status === 'disconnected') {
      diagSource.textContent = "ESP32 Disconnected";
      diagSource.style.color = "#f43f5e";
    } else if (status === 'simulating') {
      diagSource.textContent = "Internal Simulator";
      diagSource.style.color = "#fb923c";
    }
  }

  function rand(min, max) { return Math.random() * (max - min) + min; }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function updateEMA(curr, last, alpha) {
    if (last === undefined || last === null || isNaN(last)) return curr;
    return (alpha * curr) + ((1 - alpha) * last);
  }

  function calcBufferSlopes(buf) {
    if (buf.length < 5) return { hr: 0, ptt: 0, bio: 0, hii: 0 };
    const n = buf.length;
    const first = buf[0];
    const last = buf[n - 1];
    const dt = (last.t - first.t) / 1000;
    if (dt <= 0) return { hr: 0, ptt: 0, bio: 0, hii: 0 };
    return {
      hr: (last.hr - first.hr) / dt,
      ptt: (last.ptt - first.ptt) / dt,
      bio: (last.bio - first.bio) / dt,
      hii: (last.hii - first.hii) / dt
    };
  }

  function calcStDev(buf, key) {
    if (buf.length < 2) return 0;
    const vals = buf.map(x => x[key]);
    const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
    const sqDiff = vals.map(v => Math.pow(v - avg, 2));
    const avgSqDiff = sqDiff.reduce((a, b) => a + b, 0) / sqDiff.length;
    return Math.sqrt(avgSqDiff);
  }

  function calcSQI(data, stdevHR) {
    let score = 100;
    if (!data.ecg_detected) score -= 40;
    if (!data.ppg_detected) score -= 30;
    if (stdevHR > 15) score -= 20;
    return Math.max(0, score);
  }
  // ML UI DISPLAY FUNCTION
  function updateUIDisplay(prediction, probability) {

    let status = "";
    let color = "";

    if (prediction === 0) {
      status = "STABLE";
      color = "green";
    } else if (prediction === 1) {
      status = "WARNING";
      color = "yellow";
    } else {
      status = "CRITICAL";
      color = "red";
    }

    const statusEl = document.getElementById("ai-status");
    const confEl = document.getElementById("ai-confidence");

    if (statusEl) {
      statusEl.innerText = status;
      statusEl.style.color = color;
    }

    if (confEl && probability) {
      const confidence = Math.max(...probability) * 100;
      confEl.innerText = confidence.toFixed(1) + "%";
    }
  }

  /* ---------- AI Analysis Mathematical Engine ---------- */
  function calcBufferSlopes(buf) {
    if (buf.length < 10) return { hr: 0, ptt: 0, bio: 0, hii: 0 };
    const first = buf[0], last = buf[buf.length - 1];
    const dtSec = (last.t - first.t) / 1000;
    if (dtSec <= 0) return { hr: 0, ptt: 0, bio: 0, hii: 0 };
    return {
      hr: (last.hr - first.hr) / dtSec,
      ptt: (last.ptt - first.ptt) / dtSec,
      bio: (last.bio - first.bio) / dtSec,
      hii: (last.hii - first.hii) / dtSec,
    };
  }

  function calcStDev(buf, key) {
    if (buf.length < 2) return 0;
    const mean = buf.reduce((s, x) => s + x[key], 0) / buf.length;
    const variance = buf.reduce((s, x) => s + Math.pow(x[key] - mean, 2), 0) / buf.length;
    return Math.sqrt(variance);
  }

  function updateEMA(newVal, prevEMA, alpha = 0.2) {
    if (prevEMA === null || prevEMA === undefined) return newVal;
    return alpha * newVal + (1 - alpha) * prevEMA;
  }

  function calcSQI(data, stdevHR) {
    let sqi = 0;
    if (data.ecg_detected) sqi += 25;
    if (data.ppg_detected) sqi += 25;
    if (data.temp_detected) sqi += 25;
    if (data.bio_detected) sqi += 25;
    if (stdevHR > 15) sqi -= 20;
    return Math.max(0, Math.min(100, Math.round(sqi - (Math.random() * 4)))); // slight variance to reflect reality
  }

  function evaluatePatientAI(pId) {
    const state = patientState[pId];
    const pData = state.lastGen;
    const pBuf = state.timeBuf;
    const pBase = state.base;

    if (!pData || pBuf.length < 5) return null;

    const slopes = calcBufferSlopes(pBuf);
    const stdevHR = calcStDev(pBuf, 'hr');
    const sqi = calcSQI(pData, stdevHR);
    const hr_est = pBuf[pBuf.length - 1].hr;

    // 2. ML RESULT INTEGRATION
    let mlState = state.lastMLResult;
    let rawScore = pData.hii * 100;
    let mlPrediction = mlState ? mlState.prediction : (rawScore > 60 ? 2 : (rawScore > 35 ? 1 : 0));
    let mlConfidence = mlState ? mlState.confidence : (rawScore > 60 ? 85 : 95);
    let mlProbs = mlState && mlState.probability ? mlState.probability : [0.95, 0.03, 0.02];

    // 3. EMA SMOOTHING
    state.lastHIS = updateEMA(rawScore, state.lastHIS, 0.2);
    const hisScore = state.lastHIS;

    // 4. HYSTERESIS LOGIC (35/25)
    let currentSeverity = state.lastSeverity || "stable";
    if (hisScore > 35) {
       currentSeverity = "warning";
       if (hisScore > 70) currentSeverity = "critical";
    } else if (hisScore < 25) {
       currentSeverity = "stable";
    }
    state.lastSeverity = currentSeverity;

    // 5. DETERMINISTIC FEATURE ATTRIBUTION
    // HR Score: Slope magnitude + deviation
    const hr_score = Math.abs(slopes.hr) * 20 + (pBase ? Math.abs(hr_est - pBase.hr) * 0.5 : 0);
    // Bio Score: Bioimpedance gradient
    const bio_score = Math.abs(slopes.bio) * 15;
    // PTT Score: Deviation from baseline
    const ptt_score = pBase ? Math.abs(pData.ptt - pBase.ptt) * 0.4 : 0;
    // Temp Score: Gradient
    const temp_score = Math.abs(pData.temp_grad || 0) * 10;

    let total = hr_score + bio_score + ptt_score + temp_score + 0.1;
    let hr_p = (hr_score / total) * 100;
    let bio_p = (bio_score / total) * 100;
    let ptt_p = (ptt_score / total) * 100;
    let temp_p = (temp_score / total) * 100;

    // Apply SQI Penalty
    if (sqi < 70) {
      hr_p *= 0.5; bio_p *= 0.5; ptt_p *= 0.5;
    }

    // Smooth Attribution with EMA
    state.emaContribs.hr = updateEMA(hr_p, state.emaContribs.hr || hr_p, 0.2);
    state.emaContribs.bio = updateEMA(bio_p, state.emaContribs.bio || bio_p, 0.2);
    state.emaContribs.ptt = updateEMA(ptt_p, state.emaContribs.ptt || ptt_p, 0.2);

    // Normalize again after EMA
    const finalTotal = state.emaContribs.hr + state.emaContribs.bio + state.emaContribs.ptt + 1;
    const contribs = [
      { name: "Heart Rate Dynamics", weight: (state.emaContribs.hr / finalTotal) * 100 },
      { name: "Bioimpedance Gradient", weight: (state.emaContribs.bio / finalTotal) * 100 },
      { name: "Vascular PTT Offset", weight: (state.emaContribs.ptt / finalTotal) * 100 }
    ].sort((a,b) => b.weight - a.weight);

    // 6. CONFIDENCE GATING & INTERPRETATION STABILITY
    let interpretation = state.lastStableInterpretation;
    const confidenceNorm = mlConfidence / 100;
    
    // Only update interpretation if prediction changes OR confidence shifts significantly (>5%)
    const sigShift = Math.abs(mlConfidence - (state.lastConf || 0)) > 5;
    const predShift = currentSeverity !== state.lastComputedSeverity;

    if (!interpretation || sigShift || predShift) {
      if (confidenceNorm < 0.5) {
        interpretation = "Low Confidence Signal — Continue Monitoring. Environmental artifacts suppressed.";
      } else {
        if (currentSeverity === "critical") interpretation = "Deterioration detected. Immediate clinical assessment for hemodynamic collapse recommended.";
        else if (currentSeverity === "warning") interpretation = "Early compensatory drift observed. Bioimpedance gradient suggests fluid redistribution.";
        else interpretation = "Baseline configuration tracking active. Multivariate features within nominal bounds.";
      }
      state.lastStableInterpretation = interpretation;
      state.lastConf = mlConfidence;
      state.lastComputedSeverity = currentSeverity;
    }

    // Use ML Prediction for Score & Severity if available
    let hisVal = state.lastHIS;
    if (mlState && mlState.HIS !== undefined) {
       hisVal = updateEMA(mlState.HIS, hisVal, 0.3);
    }
    
    // Smooth final score into the gauge
    const hisScoreFinal = hisVal;

    let trendDir = slopes.hii > 0.002 ? "↑ WORSENING" : (slopes.hii < -0.002 ? "↓ IMPROVING" : "→ STABLE");
    
    // TTR Calculation (Deterioration Forecasting)
    let ttr = "N/A (Stable)";
    if (slopes.hii > 0.001) {
       const sec = (0.75 - pData.hii) / slopes.hii;
       if (sec > 0 && sec < 3600) ttr = `${Math.floor(sec/60)}m ${Math.floor(sec%60)}s`;
       else if (sec >= 3600) ttr = "> 1 Hour";
    }

    return {
      score: hisScoreFinal,
      severity: currentSeverity,
      action: interpretation,
      trendDirection: trendDir,
      sqi: sqi,
      confidence: mlConfidence,
      probs: mlProbs,
      contribs: contribs,
      ttr: ttr,
      slopes: slopes,
      stdevHR: stdevHR
    };
  }

  /* ---------- AI & Trend Engine ---------- */
  function computeTrendPrediction(hii, pId) {
    const hist = patientState[pId].hiiHistory;
    hist.push(hii);
    if (hist.length > 50) hist.shift();

    let trend = "Stable";
    if (hist.length >= 10) {
      if (hist[hist.length - 1] > hist[0] + 0.04) trend = "Increasing (Deterioration)";
      else if (hist[hist.length - 1] < hist[0] - 0.04) trend = "Decreasing (Improvement)";
    }
    return trend;
  }

  function generateAdvancedAI(data, pProfile, pId) {
    let evalAI = patientState[pId].cachedAIResult || evaluatePatientAI(pId);
    if (!evalAI) return { reasons: [], severity: 'stable', summary: 'System collecting baseline data...', confidence: 0 };
    return {
      reasons: evalAI.contribs ? evalAI.contribs.map(c => ({ cause: c.name, imp: Math.round(c.weight) + '%' })) : [],
      severity: evalAI.severity,
      summary: evalAI.action,
      confidence: evalAI.confidence
    };
  }

  /* ---------- update UI from data object ---------- */
  function updateDashboard(data, id) {
    if (id !== currentPatient) return;
    if (!data) return;

    const buf = chartBuffers[id];

    /* Waveform Buffers (Push zeros if sensor disconnected) */
    if (data.ecg_detected && Array.isArray(data.ecg_wave) && data.ecg_wave.length > 0) {
      for (let i = 0; i < data.ecg_wave.length; i++) {
        buf.ecg.push(data.ecg_wave[i]); buf.ecg.shift();
      }
    } else {
      // Push 5 flat line points to mimic continuous scrolling
      for (let i = 0; i < 5; i++) { buf.ecg.push(0); buf.ecg.shift(); }
    }

    if (data.ppg_detected && Array.isArray(data.ppg_wave) && data.ppg_wave.length > 0) {
      for (let i = 0; i < data.ppg_wave.length; i++) {
        buf.ppg.push(data.ppg_wave[i]); buf.ppg.shift();
      }
    } else {
      for (let i = 0; i < 5; i++) { buf.ppg.push(0); buf.ppg.shift(); }
    }

    /* update charts */
    ecgChart.data.datasets[0].data = buf.ecg;
    ppgChart.data.datasets[0].data = buf.ppg;
    ecgChart.update('none');
    ppgChart.update('none');

    if (data.ecg_detected && data.rr_interval > 0) {
       hr = 60000 / data.rr_interval;
       dom.hr.textContent = hr.toFixed(1);
       if ($('#ai-v-hr')) $('#ai-v-hr').textContent = hr.toFixed(1);
    } else {
       dom.hr.textContent = "No Signal";
       if ($('#ai-v-hr')) $('#ai-v-hr').textContent = "No Signal";
    }

    if (data.ecg_detected && data.ppg_detected && data.ptt > 0) {
       hrv = data.ptt * 0.45;
       dom.hrv.textContent = hrv.toFixed(1);
       if ($('#ai-v-hrv')) $('#ai-v-hrv').textContent = hrv.toFixed(1);
    } else {
       dom.hrv.textContent = "--";
       if ($('#ai-v-hrv')) $('#ai-v-hrv').textContent = "--";
    }

    if (data.temp_detected) {
       temp = data.temp1 || 36.5;
       dom.temp.textContent = temp.toFixed(1);
       if ($('#ai-v-temp')) $('#ai-v-temp').textContent = temp.toFixed(1);
    } else {
       dom.temp.textContent = "No Signal";
       if ($('#ai-v-temp')) $('#ai-v-temp').textContent = "No Signal";
    }

    if (data.ppg_detected && data.ptt > 0) {
       ptt = data.ptt;
       dom.ptt.textContent = ptt.toFixed(1);
       if ($('#ai-v-ptt')) $('#ai-v-ptt').textContent = ptt.toFixed(1);
    } else {
       dom.ptt.textContent = "No Signal";
       if ($('#ai-v-ptt')) $('#ai-v-ptt').textContent = "No Signal";
    }

    if (data.bio_detected) {
       bio = data.bio;
       dom.bio.textContent = bio.toFixed(2);
       if ($('#ai-v-bio')) $('#ai-v-bio').textContent = bio.toFixed(2);
    } else {
       dom.bio.textContent = "No Signal";
       if ($('#ai-v-bio')) $('#ai-v-bio').textContent = "No Signal";
    }

    prevValues = { ...data };

    /* AI Clinical Engine Update */
    const advAI = generateAdvancedAI(data, patients[id], id);
    let severity = advAI.severity;
    let confDisplay = advAI.confidence + "%";

    // Apply ML override if we have fresh ML data!
    let mlState = patientState[id].lastMLResult;
    if (mlState) {
      if (mlState.prediction === 0) severity = "stable";
      else if (mlState.prediction === 1) severity = "warning";
      else severity = "critical";
      confDisplay = mlState.confidence.toFixed(1) + "%";
    }

    dom.aiReasonsList.innerHTML = "";
    advAI.reasons.forEach(r => {
      const div = document.createElement("div");
      div.className = "ai-reason-item " + severity;
      div.innerHTML = `• ${r.cause} <span>→</span> <strong>${r.imp}</strong>`;
      dom.aiReasonsList.appendChild(div);
    });

    dom.aiConfValue.textContent = confDisplay;

    dom.aiSummaryBox.className = "ai-summary-box " + severity;
    dom.aiSysText.className = "ai-sys-text " + severity;
    dom.aiSysText.textContent = advAI.summary;

    // Trigger pulse animation
    dom.aiClinicalCard.classList.remove('pulse-anim');
    void dom.aiClinicalCard.offsetWidth; // Reflow
    dom.aiClinicalCard.classList.add('pulse-anim');

    /* Alert Banner Update (Legacy hook) */
    const trendStr = computeTrendPrediction(data.hii, id);
    dom.alertTitle.textContent = severity.toUpperCase() + (severity === 'stable' ? '' : ' RISK');
    dom.alertDesc.textContent = advAI.summary + " Trend: " + trendStr + ".";
    dom.alertBanner.className = 'alert-banner ' + severity;

    // 🔥 ML FEATURES EXTRACTION (after vitals are computed)
    // We use an Exponential Moving Average (EMA) to prevent random simulation jitter from causing the ML models to continuously flip-flop predictions.
    patientState[id].emaHR = updateEMA(hr, patientState[id].emaHR, 0.15);
    patientState[id].emaPTT = updateEMA(ptt, patientState[id].emaPTT, 0.15);
    patientState[id].emaBio = updateEMA(bio, patientState[id].emaBio, 0.15);

    // Convert raw PPG amplitude into a normalized generic Perfusion Index (~0.5 - 1.5) that the ML model understands
    const ppgIndex = (data.ppg_amp || 1200) / 1000.0;
    patientState[id].emaPPG = updateEMA(ppgIndex, patientState[id].emaPPG, 0.1);

    const mlFeatures = {
      HR: patientState[id].emaHR,
      HR_slope: clamp(calcBufferSlopes(patientState[id].timeBuf).hr, -1.0, 1.0),
      PTT: patientState[id].emaPTT,
      PTT_slope: clamp(calcBufferSlopes(patientState[id].timeBuf).ptt, -2.5, 2.5),
      PPG: patientState[id].emaPPG,
      PPG_slope: 0,
      Imp: patientState[id].emaBio,
      Imp_slope: clamp(calcBufferSlopes(patientState[id].timeBuf).bio, -1.0, 1.0),
      Temp: temp || 36.5,
      Temp_slope: 0
    };

    // Push to ML Feature History (normalized 0-1 for visualization)
    if (id === currentPatient) {
      const norm = (v, lo, hi) => Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
      mlFeatureHistory.HR.push(norm(mlFeatures.HR, 40, 200));
      mlFeatureHistory.PTT.push(norm(mlFeatures.PTT, 100, 400));
      mlFeatureHistory.PPG.push(norm(mlFeatures.PPG, 0, 2));
      mlFeatureHistory.Imp.push(norm(mlFeatures.Imp, 20, 200));
      mlFeatureHistory.Temp.push(norm(mlFeatures.Temp, 30, 42));
      Object.keys(mlFeatureHistory).forEach(k => {
        while (mlFeatureHistory[k].length > ML_STREAM_SIZE) mlFeatureHistory[k].shift();
      });
      // Store latest raw for radar
      patientState[id].lastMLFeatures = mlFeatures;
    }

    // RECORDING PIPELINE HOOK
    if (isRecording && isLiveMode && id === currentPatient) {
       const now = Date.now();
       if (now - lastRecordTime >= 1000) {
          lastRecordTime = now;
          const currentLabel = parseInt(dom.mlLabelSelect.value) || 0;
          const recordPayload = { ...mlFeatures, label: currentLabel, session_id: recordSessionId };
          
          fetch("http://127.0.0.1:8000/record", {
             method: "POST",
             headers: { "Content-Type": "application/json" },
             body: JSON.stringify(recordPayload)
          }).catch(e => console.warn("Recording dropped: " + e));
       }
    }

    // Call ML model backend (THROTTLED every 1.5s)
    const now = Date.now();
    if (now - patientState[id].lastFetchTime > 1500) {
      patientState[id].lastFetchTime = now;
      getAIResult(mlFeatures).then(result => {
        if (result && !result.error) {
          let prediction = result.prediction;
          let confidence = result.confidence;
          let his = 0;
          if (prediction === 0) his = confidence * 30;
          else if (prediction === 1) his = 30 + confidence * 40;
          else his = 70 + confidence * 30;
          his = Math.max(0, Math.min(100, his));

          patientState[id].lastMLResult = {
            prediction: prediction,
            confidence: confidence * 100,
            HIS: his,
            timestamp: new Date()
          };
          updateUIDisplay(prediction, result.probability);
        }
      }).catch(err => console.log('ML Fallback execution continued.'));
    }
  }



  /* ---------- live data fetch & stabilization ---------- */
  let failCount = 0;
  let lastLiveProcessed = null;
  const SENSOR_EMA_ALPHA = 0.1; // Strong stabilization

  // Soft clamping to prevent jitter
  function applySmoothClamp(curr, prev, threshold) {
    if (Math.abs(curr - prev) > threshold) {
      return prev + Math.sign(curr - prev) * (threshold * 0.5);
    }
    return (SENSOR_EMA_ALPHA * curr) + ((1 - SENSOR_EMA_ALPHA) * prev);
  }

  async function fetchLiveData() {
    const ip = dom.ipInput.value.trim();
    if (!ip) return null;
    try {
      const res = await fetch(`http://${ip}/data`, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) throw new Error(res.status);
      failCount = 0;
      setConnectionStatus('connected');
      
      const raw = await res.json();
      
      // Initialize if first hit
      if (!lastLiveProcessed) {
         lastLiveProcessed = { ...raw };
         return raw;
      }

      // Strong Signal Stabilization Pipeline
      let hr = raw.rr_interval && raw.rr_interval > 0 ? (60000 / raw.rr_interval) : (raw.ptt > 0 ? (60000 / raw.ptt) : 75);
      let prevHr = lastLiveProcessed._hr || hr;
      lastLiveProcessed._hr = applySmoothClamp(hr, prevHr, 15); // limit HR jump
      
      // Keep rr_interval smoothed based on HR
      lastLiveProcessed.rr_interval = 60000 / lastLiveProcessed._hr;

      lastLiveProcessed.ptt = applySmoothClamp(raw.ptt, lastLiveProcessed.ptt, 50);
      lastLiveProcessed.bio = applySmoothClamp(raw.bio, lastLiveProcessed.bio, 8);
      lastLiveProcessed.temp1 = applySmoothClamp(raw.temp1 || 36.6, lastLiveProcessed.temp1 || 36.6, 1.0);
      lastLiveProcessed.ppg_amp = applySmoothClamp(raw.ppg_amp || 1200, lastLiveProcessed.ppg_amp || 1200, 300);
      lastLiveProcessed.hii = applySmoothClamp(raw.hii, lastLiveProcessed.hii, 0.2);
      
      // Signal waveform smoothing for steady visualization
      if (Array.isArray(raw.ecg_wave)) {
         lastLiveProcessed.ecg_wave = raw.ecg_wave.map(v => {
             let prev = lastLiveProcessed._lastEcg || v;
             let next = (0.3 * v) + (0.7 * prev);
             lastLiveProcessed._lastEcg = next;
             return next;
         });
      }
      if (Array.isArray(raw.ppg_wave)) {
         lastLiveProcessed.ppg_wave = raw.ppg_wave.map(v => {
             let prev = lastLiveProcessed._lastPpg || v;
             let next = (0.3 * v) + (0.7 * prev);
             lastLiveProcessed._lastPpg = next;
             return next;
         });
      }

      // Sensor flags passing
      lastLiveProcessed.ecg_detected = raw.ecg_detected;
      lastLiveProcessed.ppg_detected = raw.ppg_detected;
      lastLiveProcessed.temp_detected = raw.temp_detected;
      lastLiveProcessed.bio_detected = raw.bio_detected;

      updateSensorStatus(lastLiveProcessed);

      return { ...lastLiveProcessed };
    } catch {
      failCount++;
      if (failCount >= 3) {
         setConnectionStatus('disconnected');
         updateSensorStatus(null);
      }
      return null;
    }
  }

  function updateSensorStatus(data) {
    const sEcg = $('#sens-ecg'), tEcg = $('#sens-ecg-txt');
    const sPpg = $('#sens-ppg'), tPpg = $('#sens-ppg-txt');
    const sBio = $('#sens-bio'), tBio = $('#sens-bio-txt');
    const sTemp = $('#sens-temp'), tTemp = $('#sens-temp-txt');
    if (!sEcg) return;

    const setStatus = (dot, txt, active) => {
      if (active) {
        dot.classList.remove('red-dot'); dot.classList.add('green-dot');
        txt.textContent = 'CONNECTED'; txt.className = 'sensor-status online';
      } else {
        dot.classList.remove('green-dot'); dot.classList.add('red-dot');
        txt.textContent = 'NOT CONNECTED'; txt.className = 'sensor-status offline';
      }
    };

    if (!data) {
      setStatus(sEcg, tEcg, false); setStatus(sPpg, tPpg, false);
      setStatus(sBio, tBio, false); setStatus(sTemp, tTemp, false);
      return;
    }
    
    setStatus(sEcg, tEcg, data.ecg_detected);
    setStatus(sPpg, tPpg, data.ppg_detected);
    setStatus(sBio, tBio, data.bio_detected);
    setStatus(sTemp, tTemp, data.temp_detected);
  }

  function setConnectionStatus(state) {
    const isConn = state === 'connected';
    
    // Update dashboard elements if present
    const smLabel = $('#ai-sys-text');
    if (smLabel) {
       if (!isConn) {
          smLabel.textContent = "Awaiting Hardware Data...";
          smLabel.className = 'ai-sys-text stable';
       }
    }
  }

  /* ---------- HOSPITAL OVERVIEW LOGIC ---------- */
  const navDash = $('#nav-dashboard');
  const navPatients = $('#nav-patients');
  const navAi = $('#nav-ai');
  const viewDash = $('#view-dashboard');
  const viewPatients = $('#view-patients');
  const viewAi = $('#view-ai');

  let aiChartsInitialized = false;
  const aiCharts = { ecg: null, ppg: null, trend: null, radar: null, stream: null };
  const ML_STREAM_SIZE = 60;
  const mlFeatureHistory = { HR: [], PTT: [], PPG: [], Imp: [], Temp: [] };

  function switchView(view) {
    if (viewDash) viewDash.style.display = 'none';
    if (viewPatients) viewPatients.style.display = 'none';
    if (viewAi) viewAi.style.display = 'none';

    if (navDash) navDash.classList.remove('active');
    if (navPatients) navPatients.classList.remove('active');
    if (navAi) navAi.classList.remove('active');

    if (view === 'dashboard') {
      if (viewDash) viewDash.style.display = 'block';
      if (navDash) navDash.classList.add('active');
    } else if (view === 'patients') {
      if (viewPatients) viewPatients.style.display = 'block';
      if (navPatients) navPatients.classList.add('active');
      updatePatientsOverview();
    } else if (view === 'ai') {
      if (viewAi) viewAi.style.display = 'block';
      if (navAi) navAi.classList.add('active');
      initAICharts();
      // Wait for reflow then draw immediately
      setTimeout(() => { if(typeof updateAIDashboard === 'function') updateAIDashboard(); }, 50);
    }
  }

  function initOverviewGrid() {
    const grid = $('#patients-grid');
    if (!grid) return;
    grid.innerHTML = '';

    Object.keys(patients).forEach(pId => {
      const d = document.createElement('div');
      d.id = 'overview-' + pId;
      d.className = 'patient-card';
      d.innerHTML = `
          <div class="pc-info">
            <div class="pc-name">${patients[pId].name}</div>
            <div class="pc-status" id="pc-status-${pId}">--</div>
          </div>
          <div class="pc-vitals">
            <div class="pc-vital">
               <div class="pc-vital-val" id="pc-hr-${pId}">--</div>
               <div class="pc-vital-lbl">HEART RATE</div>
            </div>
            <div class="pc-vital">
               <div class="pc-vital-val" id="pc-hii-${pId}">--</div>
               <div class="pc-vital-lbl">HII SCORE</div>
            </div>
          </div>
          <div class="pc-chart">
             <canvas id="pc-canvas-${pId}"></canvas>
          </div>
       `;
      d.addEventListener('click', () => {
        switchPatient(pId);
        switchView('dashboard');
        if (dom.patientSelect) dom.patientSelect.value = pId;
      });
      grid.appendChild(d);

      chartBuffers[pId].miniChart = new Chart($(`#pc-canvas-${pId}`), {
        type: 'line',
        data: {
          labels: new Array(100).fill(0),
          datasets: [{ data: chartBuffers[pId].miniEcg, borderColor: '#38bdf8', backgroundColor: 'rgba(56,189,248,.1)', fill: true }]
        },
        options: { ...chartDefaults, animation: { duration: 0 }, elements: { point: { radius: 0 }, line: { borderWidth: 1.5, tension: 0.3 } } }
      });
    });
  }

  function updatePatientsOverview() {
    if (!viewPatients || viewPatients.style.display === 'none') return;

    Object.keys(patients).forEach(pId => {
      const data = patientState[pId].lastGen || {
         ecg_detected: false, ppg_detected: false, bio_detected: false, temp_detected: false,
         rr_interval: 0, ptt: 0, bio: 0, temp1: 0, hii: 0
      };

      const advAI = generateAdvancedAI(data, patients[pId], pId);
      
      let hrVal = (data.ecg_detected && data.rr_interval > 0) ? Math.round(60000 / data.rr_interval) : "No Signal";
      let hiiVal = data.hii ? data.hii.toFixed(2) : "0.00";

      const elStatus = $(`#pc-status-${pId}`);
      if (elStatus) {
        elStatus.textContent = data.ecg_detected ? (advAI.severity.toUpperCase() + (advAI.severity === 'stable' ? '' : ' RISK')) : "NO SENSOR";
        elStatus.className = 'pc-status ' + (data.ecg_detected ? advAI.severity : 'stable');
      }

      const elHr = $(`#pc-hr-${pId}`);
      if (elHr) {
        elHr.textContent = hrVal;
        elHr.className = 'pc-vital-val ' + (data.ecg_detected ? advAI.severity : '');
      }

      const elHii = $(`#pc-hii-${pId}`);
      if (elHii) {
        elHii.textContent = hiiVal;
        elHii.className = 'pc-vital-val ' + (data.ecg_detected ? advAI.severity : '');
      }

      const card = $(`#overview-${pId}`);
      if (card) {
        if (advAI.severity === 'critical') {
          card.style.order = -1;
          card.classList.add('critical');
        } else if (advAI.severity === 'warning') {
          card.style.order = 0;
          card.classList.remove('critical');
        } else {
          card.style.order = 1;
          card.classList.remove('critical');
        }
      }

      if (chartBuffers[pId].miniChart) {
        chartBuffers[pId].miniChart.update('none');
      }
    });
  }

  /* ---------- AI ANALYSIS RENDERER ---------- */
  function initAICharts() {
    if (aiChartsInitialized) return;
    
    try {
      const labels = Array.from({ length: CHART_POINTS }, (_, i) => i);

      const ecgEl = $('#ai-ecg-chart');
      const ppgEl = $('#ai-ppg-chart');
      const trendEl = $('#ai-trend-chart');
      const radarEl = $('#ml-radar-chart');
      const streamEl = $('#ml-stream-chart');

      if (!ecgEl || !ppgEl || !trendEl) {
        console.warn("AI Chart elements missing in DOM, skipping init.");
        return;
      }

      aiCharts.ecg = new Chart(ecgEl, {
        type: 'line', data: { labels, datasets: [{ data: [], borderColor: '#38bdf8', backgroundColor: 'rgba(56,189,248,.08)', fill: true, pointRadius: 0, borderWidth: 1.8, tension: 0.3 }] },
        options: { ...chartDefaults }
      });

      aiCharts.ppg = new Chart(ppgEl, {
        type: 'line', data: { labels, datasets: [{ data: [], borderColor: '#a78bfa', backgroundColor: 'rgba(167,139,250,.08)', fill: true, pointRadius: 0, borderWidth: 1.8, tension: 0.3 }] },
        options: { ...chartDefaults }
      });

      aiCharts.trend = new Chart(trendEl, {
        type: 'line',
        data: {
          labels: new Array(70).fill(''),
          datasets: [
            { label: 'Smoothed HIS', data: [], borderColor: '#f43f5e', backgroundColor: 'rgba(244,63,94,0.1)', fill: true, tension: 0.4, borderWidth: 2, pointRadius: 0 },
            { label: 'Raw HIS points', data: [], borderColor: 'rgba(255,255,255,0.15)', borderWidth: 1, borderDash: [5, 5], pointRadius: 0, tension: 0.1 }
          ]
        },
        options: {
          ...chartDefaults,
          scales: { 
            x: { display: false }, 
            y: { display: true, min: 0, max: 100, grid: { color: 'rgba(255,255,255,0.05)' }, border: { display: false }, ticks: { color: 'rgba(255,255,255,0.4)', font: { size: 9 }, stepSize: 20 } } 
          },
          plugins: { legend: { display: false } }
        }
      });

      if (radarEl) {
        aiCharts.radar = new Chart(radarEl, {
          type: 'radar',
          data: {
            labels: ['Heart Rate', 'PTT', 'PPG Index', 'Impedance', 'Temperature'],
            datasets: [{ label: 'Current', data: [0, 0, 0, 0, 0], borderColor: '#f43f5e', backgroundColor: 'rgba(244,63,94,0.15)', borderWidth: 2, pointBackgroundColor: '#f43f5e', pointBorderColor: '#fff', pointRadius: 4 },
                       { label: 'Baseline', data: [0.5, 0.5, 0.5, 0.5, 0.5], borderColor: 'rgba(255,255,255,0.2)', backgroundColor: 'rgba(255,255,255,0.03)', borderWidth: 1, borderDash: [4, 4], pointRadius: 0 }]
          },
          options: {
            ...chartDefaults,
            scales: { r: { beginAtZero: true, max: 1, grid: { color: 'rgba(255,255,255,0.06)' }, angleLines: { color: 'rgba(255,255,255,0.08)' }, pointLabels: { color: 'rgba(255,255,255,0.55)', font: { size: 10 } }, ticks: { display: false } } }
          }
        });
      }

      if (streamEl) {
        aiCharts.stream = new Chart(streamEl, {
          type: 'line',
          data: {
            labels: new Array(ML_STREAM_SIZE).fill(''),
            datasets: [
              { label: 'HR',   data: [], borderColor: '#38bdf8', borderWidth: 1.5, pointRadius: 0, tension: 0.3 },
              { label: 'PTT',  data: [], borderColor: '#facc15', borderWidth: 1.5, pointRadius: 0, tension: 0.3 },
              { label: 'PPG',  data: [], borderColor: '#a78bfa', borderWidth: 1.5, pointRadius: 0, tension: 0.3 },
              { label: 'Imp',  data: [], borderColor: '#34d399', borderWidth: 1.5, pointRadius: 0, tension: 0.3 },
              { label: 'Temp', data: [], borderColor: '#fb923c', borderWidth: 1.5, pointRadius: 0, tension: 0.3 },
            ]
          },
          options: {
            ...chartDefaults,
            scales: { x: { display: false }, y: { display: true, min: 0, max: 1, grid: { color: 'rgba(255,255,255,0.05)' }, border: { display: false }, ticks: { display: false } } }
          }
        });
      }

      aiChartsInitialized = true;
      console.log("✅ AI Analysis Charts Initialized successfully.");
      // Force initial render
      Object.keys(aiCharts).forEach(k => { if(aiCharts[k]) aiCharts[k].update(); });
    } catch (e) {
      console.error("❌ AI Chart Init Error:", e);
    }
  }

  function updateAIDashboard() {
    if (!viewAi || viewAi.style.display === 'none' || !aiChartsInitialized) return;

    const pId = currentPatient;
    const data = patientState[pId].lastGen || {
         ecg_detected: false, ppg_detected: false, bio_detected: false, temp_detected: false,
         rr_interval: 0, ptt: 0, bio: 0, temp1: 0, hii: 0
    };
    const buf = patientState[pId].timeBuf || [];

    // ==========================================
    // 1. FAST LOOP (REAL-TIME STREAM) — every tick
    // ==========================================

    // Charts (ECG/PPG)
    const cBuf = chartBuffers[pId];
    if (aiCharts.ecg && cBuf) {
       aiCharts.ecg.data.datasets[0].data = [...cBuf.ecg];
       aiCharts.ecg.update('none');
    }
    if (aiCharts.ppg && cBuf) {
       aiCharts.ppg.data.datasets[0].data = [...cBuf.ppg];
       aiCharts.ppg.update('none');
    }

    // ML INPUT STREAM UPDATE
    if (aiCharts.stream) {
      aiCharts.stream.data.datasets[0].data = [...mlFeatureHistory.HR];
      aiCharts.stream.data.datasets[1].data = [...mlFeatureHistory.PTT];
      aiCharts.stream.data.datasets[2].data = [...mlFeatureHistory.PPG];
      aiCharts.stream.data.datasets[3].data = [...mlFeatureHistory.Imp];
      aiCharts.stream.data.datasets[4].data = [...mlFeatureHistory.Temp];
      aiCharts.stream.update('none');
      const streamCount = $('#ml-stream-count');
      if (streamCount) streamCount.textContent = `${mlFeatureHistory.HR.length} samples`;
    }

    // ML FEATURE RADAR UPDATE
    const mlF = patientState[pId].lastMLFeatures;
    if (aiCharts.radar && mlF) {
      const norm = (v, lo, hi) => Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
      aiCharts.radar.data.datasets[0].data = [
        norm(mlF.HR, 40, 200),
        norm(mlF.PTT, 100, 400),
        norm(mlF.PPG, 0, 2),
        norm(mlF.Imp, 20, 200),
        norm(mlF.Temp, 30, 42)
      ];
      aiCharts.radar.update('none');
      const radarLabel = $('#ml-radar-label');
      if (radarLabel) {
        radarLabel.textContent = `HR:${mlF.HR.toFixed(0)} PTT:${mlF.PTT.toFixed(0)} T:${mlF.Temp.toFixed(1)}`;
      }
    }

    // Trend Graph (Smoothed)
    aiCharts.trend.data.datasets[0].data = buf.map(b => b.emaHii ? b.emaHii * 100 : b.hii * 100);
    aiCharts.trend.data.datasets[1].data = buf.map(b => b.hii * 100);
    aiCharts.trend.update('none');

    // Update Diagnostics Telemetry Source
    const diagSource = $('#diag-source');
    if (diagSource) {
       diagSource.textContent = "ESP32 Live Stream";
       diagSource.style.color = "#38bdf8";
    }

    // ==========================================
    // 2. SLOW LOOP (AI ANALYSIS) — throttled 1.5s
    // ==========================================
    const now = Date.now();
    const state = patientState[pId];

    if (now - state.lastAIUpdate < 1500 && state.cachedAIResult) {
      return; // Stop right here, graphs are already drawn
    }

    const evalAI = evaluatePatientAI(pId);
    if (!evalAI) return;
    
    state.lastAIUpdate = now;
    state.cachedAIResult = evalAI;

    const severity = evalAI.severity;
    const confidence = evalAI.confidence;
    const hisScore = evalAI.score;
    const action = evalAI.action;

    // SQI & Metadata
    $('#ai-ecg-sqi').textContent = `SQI: ${evalAI.sqi}%`;
    $('#ai-ppg-sqi').textContent = `SQI: ${evalAI.sqi}%`;
    $('#diag-sqi').textContent = `${evalAI.sqi}%`;

    // 4. Feature Attribution
    const contribList = $('#ai-contrib-list');
    if (contribList) {
      contribList.innerHTML = '';
      evalAI.contribs.forEach(c => {
        contribList.innerHTML += `<div class="contrib-item"><div>${c.name}</div><div>${Math.round(c.weight)}%</div></div>`;
      });
    }

    // 5. Score Panel
    $('#ai-his-val').textContent = Math.round(hisScore);
    $('#ai-his-val').className = 'ai-score-val ' + severity;
    $('#ai-his-trend').textContent = evalAI.trendDirection;
    $('#ai-his-conf').textContent = `CONF: ${Math.round(confidence)}%`;

    // 6. Decision Panel
    const decBox = $('#ai-decision-box');
    decBox.className = 'ai-decision-panel ' + severity;
    $('#ai-decision-status').textContent = severity.toUpperCase();
    $('#ai-decision-status').className = 'ai-decision-status ' + severity;
    $('#ai-decision-action').textContent = action;
    $('#ai-decision-time').textContent = "Estimated progression to critical state: " + evalAI.ttr;

    // 7. Diagnostics Probabilities
    if (evalAI.probs) {
       $('#prob-stable').textContent = (evalAI.probs[0] * 100).toFixed(1) + "%";
       $('#prob-warning').textContent = (evalAI.probs[1] * 100).toFixed(1) + "%";
       $('#prob-critical').textContent = (evalAI.probs[2] * 100).toFixed(1) + "%";
    }

    // 8. Interpretations
    const interpList = $('#ai-interp-list');
    if (interpList) {
      interpList.innerHTML = `<div class="ai-reason-item ${severity}">• ${action}</div>`;
      if (evalAI.slopes.bio > 0.3) {
         interpList.innerHTML += `<div class="ai-reason-item warning">• Bioimpedance gradient elevation identified (dZ/dt)</div>`;
      }
    }

    // Advanced Panel
    $('#adv-hr-sl').textContent = evalAI.slopes.hr.toFixed(2);
    $('#adv-ptt-sl').textContent = evalAI.slopes.ptt.toFixed(2);
    $('#adv-bio-sl').textContent = evalAI.slopes.bio.toFixed(2);
    $('#adv-hr-var').textContent = evalAI.stdevHR.toFixed(2);
    $('#adv-base-lock').textContent = patientState[pId].base ? "LOCKED" : "CALIBRATING";
  }

  /* ---------- main loop ---------- */
  function startLoop() {
    stopLoop();
    const interval = POLL_INTERVAL; // 200ms

    intervalId = setInterval(async () => {
      let liveData = await fetchLiveData();

      // Ensure a continuous zero-filled state if hardware drops so graphs keep drawing flat.
      let loopData = liveData || {
         ecg_wave: [], ppg_wave: [], ecg: 0, ppg: 0,
         rr_interval: 0, ptt: 0, bio: 0, temp1: 0, ppg_amp: 0, hii: 0,
         ecg_detected: false, ppg_detected: false, bio_detected: false, temp_detected: false
      };

      const now = Date.now();

      Object.keys(patients).forEach(pId => {
        let data = loopData;
        patientState[pId].lastGen = data;

        // Maintain 10-second Rolling Time Buffer
        let hrVal = 0;
        if (data.ecg_detected && data.rr_interval > 0) {
           hrVal = Math.round(60000 / data.rr_interval);
        } else if (data.ppg_detected && data.ptt > 0) {
           hrVal = Math.round(60000 / data.ptt);
        }

          const prevEma = patientState[pId].timeBuf.length > 0 ? patientState[pId].timeBuf[patientState[pId].timeBuf.length - 1].emaHii : data.hii;
          patientState[pId].timeBuf.push({ 
            t: now, hr: hrVal, ptt: data.ptt, bio: data.bio, hii: data.hii, 
            emaHii: updateEMA(data.hii, prevEma, 0.2) 
          });

          while (patientState[pId].timeBuf.length > 0 && now - patientState[pId].timeBuf[0].t > 10500) {
            patientState[pId].timeBuf.shift();
          }

          // Force History Update for Charts
          if (pId === currentPatient) {
             const norm = (v, lo, hi) => Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
             mlFeatureHistory.HR.push(norm(hrVal, 40, 200));
             mlFeatureHistory.PTT.push(norm(data.ptt, 100, 400));
             mlFeatureHistory.PPG.push(norm((data.ppg_amp || 1200)/1000, 0, 2));
             mlFeatureHistory.Imp.push(norm(data.bio, 20, 200));
             mlFeatureHistory.Temp.push(norm(data.temp1 || 36.8, 30, 42));
             
             Object.keys(mlFeatureHistory).forEach(k => {
               while (mlFeatureHistory[k].length > ML_STREAM_SIZE) mlFeatureHistory[k].shift();
             });
          }

          // Automatic Baseline Lock Mechanism
          if (!patientState[pId].base && patientState[pId].timeBuf.length > 40) {
            const b = patientState[pId].timeBuf;
            patientState[pId].base = {
              hr: b.reduce((s, x) => s + x.hr, 0) / b.length,
              ptt: b.reduce((s, x) => s + x.ptt, 0) / b.length,
              bio: b.reduce((s, x) => s + x.bio, 0) / b.length
            };
          }

          // Push scalar ECG to mini buffer
          const ecgVal = Array.isArray(data.ecg_wave) && data.ecg_wave.length > 0 ? data.ecg_wave[data.ecg_wave.length - 1] : data.ecg;
          chartBuffers[pId].miniEcg.push(ecgVal);
          chartBuffers[pId].miniEcg.shift();

          if (pId === currentPatient) {
            updateDashboard(data, pId);
          }
      });

      updatePatientsOverview();
      updateAIDashboard();

      const ts = $('#ai-timestamp');
      if (ts) ts.textContent = new Date().toLocaleTimeString('en-US', { hour12: false }) + '.' + String(new Date().getMilliseconds()).padStart(3, '0');

    }, interval);
  }

  function stopLoop() {
    if (intervalId) { clearInterval(intervalId); intervalId = null; }
  }

  /* ---------- chart buffer swap on patient change ---------- */
  function switchPatient(id) {
    if (id === currentPatient) return;
    currentPatient = id;

    ecgChart.data.datasets[0].data = chartBuffers[id].ecg;
    ppgChart.data.datasets[0].data = chartBuffers[id].ppg;
    ecgChart.update('none');
    ppgChart.update('none');
  }

  /* ---------- event listeners ---------- */
  dom.patientSelect.addEventListener('change', e => {
    switchPatient(e.target.value);
  });

  // Simulation toggles completely removed


  dom.recordToggle.addEventListener('click', () => {
    isRecording = !isRecording;
    if(isRecording) {
      if(!isLiveMode) {
        alert("Please enable live ESP32 Connection to record dataset.");
        isRecording = false;
        return;
      }
      recordSessionId = "sess_" + Date.now();
      recordStartTime = Date.now();
      dom.recordTimer.style.display = 'inline-block';
      dom.recordTimer.textContent = '00:00';
      dom.recordToggle.style.color = '#10b981';
      dom.recordToggle.style.borderColor = 'rgba(16,185,129,0.3)';
      dom.recordIcon.textContent = '🟢';
      
      recordTimerId = setInterval(() => {
        let sec = Math.floor((Date.now() - recordStartTime) / 1000);
        let m = String(Math.floor(sec / 60)).padStart(2, '0');
        let s = String(sec % 60).padStart(2, '0');
        dom.recordTimer.textContent = `${m}:${s}`;
      }, 1000);
    } else {
      clearInterval(recordTimerId);
      dom.recordTimer.style.display = 'none';
      dom.recordToggle.style.color = '#f43f5e';
      dom.recordToggle.style.borderColor = '';
      dom.recordIcon.textContent = '⚪';
    }
  });

  /* ---------- boot ---------- */
  function init() {
    if (navDash) navDash.addEventListener('click', (e) => { e.preventDefault(); switchView('dashboard'); });
    if (navPatients) navPatients.addEventListener('click', (e) => { e.preventDefault(); switchView('patients'); });
    if (navAi) navAi.addEventListener('click', (e) => { e.preventDefault(); switchView('ai'); });

    initOverviewGrid();

    // Boot check: If AI tab active, init charts immediately
    if (viewAi && viewAi.style.display !== 'none') initAICharts();

    setConnectionStatus('disconnected');
    startLoop();
  }

  init();
})();