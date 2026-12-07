# Hemoguard
### AI-Powered Multimodal Hemodynamic Monitoring & Hemorrhage Early-Warning System

<p align="center">
  <b>From Reactive Monitoring to Proactive Early Warning.</b>
</p>

## Overview

**Hemoguard** is an AI-powered, non-invasive multimodal physiological monitoring system designed to identify early patterns of hemodynamic instability associated with potential internal and postoperative hemorrhage.

The system integrates multiple biosensors to continuously acquire physiological signals, processes them through a Python-based signal-processing pipeline, and applies machine learning to assess changes in a patient's hemodynamic state.

By combining ECG, PPG, bioimpedance, and temperature data, Hemoguard aims to identify concerning physiological trends that may not be apparent through isolated vital-sign measurements.

## Problem Statement

Postoperative internal bleeding can initially remain clinically silent due to the body's compensatory physiological mechanisms. Conventional monitoring may not always identify early deterioration, particularly when patients are monitored intermittently.

Hemoguard explores a multimodal approach to continuous physiological monitoring, aiming to provide an additional layer of early warning for patients at risk of hemodynamic instability.

## Proposed Solution

Hemoguard combines four physiological sensing modalities with real-time signal processing and machine learning.

The system:
- Acquires ECG and PPG signals for cardiac and peripheral pulse monitoring.
- Monitors bioimpedance and temperature variations.
- Extracts meaningful physiological features from acquired signals.
- Uses a Random Forest machine-learning model for risk classification.
- Generates a Hemodynamic Instability Index (HII).
- Displays physiological trends and risk indicators through a web-based dashboard.

## System Architecture

```text
       PHYSIOLOGICAL SENSORS
                |
     +----------+----------+
     |          |          |
    ECG        PPG     Bioimpedance
  AD8232    MAX30102       |
     |          |          |
     +----------+----------+
                |
        Temperature Sensor
                |
                v
          ESP32 MCU
       Signal Acquisition
       Filtering & Sampling
                |
                v
         Wi-Fi Communication
          HTTP / WebSocket
                |
                v
       PYTHON BACKEND (FastAPI)
                |
                v
       SIGNAL PROCESSING
        NumPy | SciPy
                |
                v
       FEATURE EXTRACTION
       - Heart Rate (HR)
       - Heart Rate Variability (HRV)
       - Pulse Transit Time (PTT)
       - PPG Amplitude
       - Bioimpedance Trends
       - Temperature Trends
                |
                v
        RANDOM FOREST MODEL
          Scikit-learn
                |
                v
     HEMODYNAMIC INSTABILITY
          INDEX (HII)
                |
                v
        WEB DASHBOARD
       HTML | CSS | JavaScript
             Chart.js
```

## Hardware Components

| Component | Purpose |
|---|---|
| ESP32 | Microcontroller and wireless data transmission |
| AD8232 ECG Module | Acquisition of cardiac electrical activity |
| MAX30102 | Optical PPG signal acquisition |
| Bioimpedance Sensor | Monitoring relative bioimpedance variations |
| Temperature Sensor | Monitoring temperature trends |

## Technology Stack

### Embedded Systems
- ESP32
- Arduino IDE
- Embedded C/C++

### Backend & Signal Processing
- Python
- FastAPI
- NumPy
- SciPy
- Pandas
- WebSockets

### Machine Learning
- Scikit-learn
- Random Forest Classifier
- Physiological Feature Extraction

### Frontend
- HTML5
- CSS3
- JavaScript
- Chart.js

## Physiological Feature Extraction

Hemoguard processes
