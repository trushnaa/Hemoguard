/*
 * ============================================================
 *  ESP32 Biomedical Monitoring System — WiFi Dashboard Edition
 *  ---------------------------------------------------------
 *  Based on the serial-only version.  Adds:
 *    • WiFi (STA mode) — connects to your router
 *    • HTTP JSON endpoint at  http://<ESP32_IP>/data
 *    • Waveform sample buffer — sends batches for smooth charts
 *    • CORS headers — so the browser dashboard can fetch directly
 *
 *  Sensors : ECG (AD8232), PPG (MAX30100), Temperature (DS18B20),
 *            Bioimpedance (analog)
 *  Output  : Serial Plotter  +  WiFi JSON  +  10-second report
 * ============================================================
 */

#include <WiFi.h>
#include <WebServer.h>
#include <Wire.h>
#include "MAX30100.h"
#include <OneWire.h>
#include <DallasTemperature.h>

/* ============================================================
   >>>  CHANGE THESE TO YOUR WiFi CREDENTIALS  <<<
   ============================================================ */

const char* WIFI_SSID     = "manoj pataskar";
const char* WIFI_PASSWORD = "pmanoj321";

/* ============================================================
   PIN DEFINITIONS
   ============================================================ */

#define ECG_PIN        34
#define LO_PLUS        32
#define LO_MINUS       33

#define ONE_WIRE_BUS    4

#define BIO_INJECT     25
#define BIO_SENSE      35

/* ============================================================
   TIMING CONSTANTS
   ============================================================ */

#define REPORT_INTERVAL_MS    10000
#define TEMP_CONVERSION_MS      800
#define BIO_SAMPLE_INTERVAL_MS  100
#define ECG_REFRACTORY_MS       300
#define PPG_REFRACTORY_MS       300

/* ============================================================
   SMOOTHING WINDOW SIZES
   ============================================================ */

#define PPG_SMOOTH_SIZE   8
#define BIO_SMOOTH_SIZE   8

/* ============================================================
   WAVEFORM BUFFER — stores samples between dashboard polls
   The dashboard fetches every ~150 ms.  At ~5 ms/loop this
   buffers ~30 points per fetch → smooth scrolling waveforms.
   ============================================================ */

#define WAVE_BUF_SIZE 60

struct WaveBuffer
{
  int   ecg[WAVE_BUF_SIZE];
  int   ppg[WAVE_BUF_SIZE];
  int   head  = 0;
  int   count = 0;

  void push(int ecgVal, int ppgVal)
  {
    ecg[head] = ecgVal;
    ppg[head] = ppgVal;
    head = (head + 1) % WAVE_BUF_SIZE;
    if (count < WAVE_BUF_SIZE) count++;
  }

  /* drain into a JSON-style array string and reset */
  void toJSON(String &ecgArr, String &ppgArr)
  {
    ecgArr = "[";
    ppgArr = "[";

    int start = (count < WAVE_BUF_SIZE) ? 0 : head;
    for (int i = 0; i < count; i++)
    {
      int idx = (start + i) % WAVE_BUF_SIZE;
      if (i > 0) { ecgArr += ","; ppgArr += ","; }
      ecgArr += String(ecg[idx]);
      ppgArr += String(ppg[idx]);
    }

    ecgArr += "]";
    ppgArr += "]";

    // reset after drain — so the next poll gets fresh samples
    count = 0;
    head  = 0;
  }
} waveBuf;

/* ============================================================
   HII WEIGHTS  (must sum to 1.0)
   ============================================================ */

#define W_PPG    0.20f
#define W_PTT    0.30f
#define W_TEMP   0.25f
#define W_BIO    0.25f

/* ============================================================
   ECG STATE
   ============================================================ */

struct ECG_State
{
  int  rawValue       = 0;
  int  prevValue      = 0;
  int  threshold      = 2100;
  bool leadsOff       = false;

  unsigned long rPeakTime     = 0;
  unsigned long prevRPeakTime = 0;
  unsigned long rrInterval    = 0;
  unsigned long lastRPeak     = 0;
} ecg;

/* ============================================================
   PPG STATE
   ============================================================ */

struct PPG_State
{
  uint16_t ir         = 0;
  uint16_t red        = 0;
  uint16_t prevIR     = 0;
  uint16_t peakVal    = 0;
  uint16_t valleyVal  = 65535;
  uint16_t amplitude  = 0;
  uint16_t smoothIR   = 0;

  bool rising         = false;
  bool fingerDetected = false;
  bool peakReady      = false;

  unsigned long peakTime = 0;
  unsigned long lastPeak = 0;

  uint16_t buf[PPG_SMOOTH_SIZE] = {0};
  uint8_t  bufIdx               = 0;
} ppg;

MAX30100 ppgSensor;
bool     ppgSensorOK = false;

/* ============================================================
   TEMPERATURE STATE
   ============================================================ */

struct Temp_State
{
  float temp1    = 0;
  float temp2    = 0;
  float gradient = 0;
  bool  sensorOK = false;
  bool  requested = false;

  unsigned long lastRequest = 0;
} tmp;

OneWire           oneWire(ONE_WIRE_BUS);
DallasTemperature tempSensors(&oneWire);

/* ============================================================
   BIOIMPEDANCE STATE
   ============================================================ */

struct Bio_State
{
  int  rawValue      = 0;
  int  baseline      = 0;
  int  deltaZ        = 0;
  bool signalPresent = false;

  unsigned long lastSample = 0;

  int     buf[BIO_SMOOTH_SIZE] = {0};
  uint8_t bufIdx               = 0;
} bio;

/* ============================================================
   PTT STATE
   ============================================================ */

struct PTT_State
{
  unsigned long value = 0;
  bool          valid = false;
} ptt;

/* ============================================================
   HII STATE
   ============================================================ */

struct HII_State
{
  float ppgScore  = 0;
  float pttScore  = 0;
  float tempScore = 0;
  float bioScore  = 0;
  float index     = 0;
  bool  valid     = false;
  const char* status = "UNKNOWN";
} hii;

/* ============================================================
   REPORT TIMING
   ============================================================ */

unsigned long lastReport = 0;

/* ============================================================
   WEB SERVER  (port 80)
   ============================================================ */

WebServer server(80);

/* ============================================================
   UTILITY — moving average uint16_t
   ============================================================ */

uint16_t smoothU16(uint16_t* buf, uint8_t size, uint8_t* idx, uint16_t val)
{
  buf[*idx] = val;
  *idx = (*idx + 1) % size;
  uint32_t sum = 0;
  for (uint8_t i = 0; i < size; i++) sum += buf[i];
  return (uint16_t)(sum / size);
}

/* ============================================================
   UTILITY — moving average int
   ============================================================ */

int smoothInt(int* buf, uint8_t size, uint8_t* idx, int val)
{
  buf[*idx] = val;
  *idx = (*idx + 1) % size;
  long sum = 0;
  for (uint8_t i = 0; i < size; i++) sum += buf[i];
  return (int)(sum / size);
}

/* ============================================================
   UTILITY — normalise value to 0.0–1.0
   ============================================================ */

float normalise(float val, float lo, float hi)
{
  if (hi <= lo) return 0.0f;
  return constrain((val - lo) / (hi - lo), 0.0f, 1.0f);
}

/* ============================================================
   INIT FUNCTIONS
   ============================================================ */

void initWiFi()
{
  Serial.print("[WiFi] Connecting to ");
  Serial.print(WIFI_SSID);

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  int attempts = 0;
  while (WiFi.status() != WL_CONNECTED && attempts < 40)
  {
    delay(500);
    Serial.print(".");
    attempts++;
  }

  if (WiFi.status() == WL_CONNECTED)
  {
    Serial.println(" CONNECTED!");
    Serial.print("[WiFi] IP Address: ");
    Serial.println(WiFi.localIP());
    Serial.println("[WiFi] Enter this IP in the dashboard to connect.");
  }
  else
  {
    Serial.println(" FAILED");
    Serial.println("[WiFi] Dashboard will not work — check credentials.");
    Serial.println("[WiFi] Serial output continues normally.");
  }
}

void initWebServer()
{
  // ---------- /data endpoint — returns all sensor data as JSON ----------
  server.on("/data", HTTP_GET, []()
  {
    // CORS headers so the browser dashboard can fetch from any origin
    server.sendHeader("Access-Control-Allow-Origin", "*");
    server.sendHeader("Access-Control-Allow-Methods", "GET");
    server.sendHeader("Cache-Control", "no-cache");

    // drain waveform buffer into JSON arrays
    String ecgArr, ppgArr;
    waveBuf.toJSON(ecgArr, ppgArr);

    // build JSON response
    String json = "{";

    // latest single-point values (for vitals display)
    json += "\"ecg\":"          + String(ecg.leadsOff ? 0 : ecg.rawValue);
    json += ",\"ppg\":"         + String(ppgSensorOK  ? (int)ppg.smoothIR : 0);
    json += ",\"ppg_amp\":"     + String(ppg.amplitude);
    json += ",\"ptt\":"         + String(ptt.value);
    json += ",\"temp_grad\":"   + String(tmp.gradient, 2);
    json += ",\"bio\":"         + String(abs(bio.deltaZ));
    json += ",\"hii\":"         + String(hii.index, 4);
    json += ",\"status\":\""    + String(hii.status) + "\"";

    // sensor detection flags
    json += ",\"ecg_detected\":"  + String(!ecg.leadsOff ? "true" : "false");
    json += ",\"ppg_detected\":"  + String((ppgSensorOK && ppg.fingerDetected) ? "true" : "false");
    json += ",\"temp_detected\":" + String(tmp.sensorOK ? "true" : "false");
    json += ",\"bio_detected\":"  + String(bio.signalPresent ? "true" : "false");

    // waveform sample arrays (buffered since last fetch)
    json += ",\"ecg_wave\":" + ecgArr;
    json += ",\"ppg_wave\":" + ppgArr;

    // additional diagnostics
    json += ",\"rr_interval\":" + String(ecg.rrInterval);
    json += ",\"temp1\":"       + String(tmp.temp1, 1);
    json += ",\"temp2\":"       + String(tmp.temp2, 1);

    json += "}";

    server.send(200, "application/json", json);
  });

  // ---------- CORS preflight ----------
  server.on("/data", HTTP_OPTIONS, []()
  {
    server.sendHeader("Access-Control-Allow-Origin", "*");
    server.sendHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    server.sendHeader("Access-Control-Allow-Headers", "*");
    server.send(204);
  });

  // ---------- root — simple status page ----------
  server.on("/", HTTP_GET, []()
  {
    String html = "<!DOCTYPE html><html><head><title>Hemoguard</title></head><body>";
    html += "<h1>Hemoguard ESP32</h1>";
    html += "<p>Status: <b>" + String(hii.status) + "</b></p>";
    html += "<p>HII: <b>" + String(hii.index, 3) + "</b></p>";
    html += "<p><a href=\"/data\">View JSON data</a></p>";
    html += "</body></html>";
    server.send(200, "text/html", html);
  });

  server.begin();
  Serial.println("[HTTP] Web server started on port 80");
}

void initECG()
{
  pinMode(ECG_PIN,  INPUT);
  pinMode(LO_PLUS,  INPUT);
  pinMode(LO_MINUS, INPUT);
  Serial.println("[ECG]  Initialised");
}

void initPPG()
{
  if (!ppgSensor.begin())
  {
    Serial.println("[PPG]  ERROR — MAX30100 not detected!");
    ppgSensorOK = false;
    return;
  }
  ppgSensor.setMode(MAX30100_MODE_SPO2_HR);
  ppgSensor.setLedsCurrent(MAX30100_LED_CURR_7_6MA,
                            MAX30100_LED_CURR_7_6MA);
  ppgSensorOK = true;
  Serial.println("[PPG]  Initialised");
}

void initTemperature()
{
  tempSensors.begin();
  tempSensors.setWaitForConversion(false);

  uint8_t count = tempSensors.getDeviceCount();
  if (count < 1)
  {
    Serial.println("[TEMP] ERROR — no DS18B20 found!");
    tmp.sensorOK = false;
    return;
  }

  tmp.sensorOK = true;

  tempSensors.requestTemperatures();
  tmp.lastRequest = millis();
  tmp.requested   = true;

  Serial.print("[TEMP] Initialised — ");
  Serial.print(count);
  Serial.println(" sensor(s)");
}

void initBioimpedance()
{
  pinMode(BIO_INJECT, OUTPUT);

  for (int i = 0; i < 10; i++)
  {
    digitalWrite(BIO_INJECT, HIGH);
    delayMicroseconds(10);
    digitalWrite(BIO_INJECT, LOW);
    delayMicroseconds(10);
  }

  delay(500);

  long sum = 0;
  for (int i = 0; i < 500; i++)
  {
    sum += analogRead(BIO_SENSE);
    delayMicroseconds(500);
  }
  bio.baseline = (int)(sum / 500);

  Serial.print("[BIO]  Initialised — baseline = ");
  Serial.println(bio.baseline);
}

/* ============================================================
   UPDATE FUNCTIONS — called every loop()
   ============================================================ */

void updateECG(unsigned long now)
{
  if (digitalRead(LO_PLUS) || digitalRead(LO_MINUS))
  {
    ecg.leadsOff  = true;
    ecg.prevValue = 0;
    return;
  }
  ecg.leadsOff = false;

  ecg.rawValue = analogRead(ECG_PIN);

  if (ecg.rawValue  > ecg.threshold  &&
      ecg.prevValue <= ecg.threshold &&
      (now - ecg.lastRPeak) > ECG_REFRACTORY_MS)
  {
    ecg.rPeakTime = now;
    ecg.lastRPeak = now;

    if (ecg.prevRPeakTime != 0)
      ecg.rrInterval = ecg.rPeakTime - ecg.prevRPeakTime;

    ecg.prevRPeakTime = ecg.rPeakTime;
  }

  ecg.prevValue = ecg.rawValue;
}

void updatePPG(unsigned long now)
{
  if (!ppgSensorOK) return;

  ppgSensor.update();
  ppg.peakReady = false;

  if (!ppgSensor.getRawValues(&ppg.ir, &ppg.red)) return;

  ppg.smoothIR = smoothU16(ppg.buf, PPG_SMOOTH_SIZE, &ppg.bufIdx, ppg.ir);

  if (ppg.smoothIR < 7000)
  {
    ppg.fingerDetected = false;
    ppg.prevIR         = ppg.smoothIR;
    ppg.rising         = false;
    ppg.valleyVal      = 65535;
    ppg.peakVal        = 0;
    return;
  }

  ppg.fingerDetected = true;

  if (ppg.smoothIR < ppg.valleyVal)
    ppg.valleyVal = ppg.smoothIR;

  if (ppg.smoothIR > ppg.prevIR)
    ppg.rising = true;

  if (ppg.smoothIR < ppg.prevIR && ppg.rising &&
      (now - ppg.lastPeak) > PPG_REFRACTORY_MS)
  {
    ppg.peakVal   = ppg.prevIR;
    ppg.peakTime  = now;
    ppg.lastPeak  = now;
    ppg.amplitude = ppg.peakVal - ppg.valleyVal;
    ppg.peakReady = true;

    ppg.valleyVal = ppg.peakVal;
    ppg.rising    = false;
  }

  ppg.prevIR = ppg.smoothIR;
}

void updateTemperature(unsigned long now)
{
  if (!tmp.sensorOK)   return;
  if (!tmp.requested)  return;
  if ((now - tmp.lastRequest) < TEMP_CONVERSION_MS) return;

  float t1 = tempSensors.getTempCByIndex(0);
  float t2 = tempSensors.getTempCByIndex(1);

  if (t1 > -100.0f && t2 > -100.0f)
  {
    tmp.temp1    = t1;
    tmp.temp2    = t2;
    tmp.gradient = fabsf(t1 - t2);
  }
  else
  {
    tmp.sensorOK = false;
  }

  tempSensors.requestTemperatures();
  tmp.lastRequest = now;
  tmp.requested   = true;
}

void updateBioimpedance(unsigned long now)
{
  if ((now - bio.lastSample) < BIO_SAMPLE_INTERVAL_MS) return;
  bio.lastSample = now;

  bio.rawValue = analogRead(BIO_SENSE);

  bio.signalPresent = (bio.rawValue >= 100 && bio.rawValue <= 3900);

  if (bio.signalPresent)
  {
    int raw = bio.rawValue - bio.baseline;
    bio.deltaZ = smoothInt(bio.buf, BIO_SMOOTH_SIZE, &bio.bufIdx, raw);
  }
}

/* ============================================================
   PTT COMPUTATION
   ============================================================ */

void computePTT()
{
  if (!ppg.peakReady)            return;
  if (ecg.rPeakTime == 0)       return;
  if (ppg.peakTime < ecg.rPeakTime) return;

  unsigned long diff = ppg.peakTime - ecg.rPeakTime;

  if (diff >= 150 && diff <= 400)
  {
    ptt.value = diff;
    ptt.valid = true;
  }
  else
  {
    ptt.valid = false;
  }
}

/* ============================================================
   HII COMPUTATION
   ============================================================ */

void computeHII()
{
  bool ppgOK  = ppg.fingerDetected && ppg.amplitude > 0;
  bool ecgOK  = !ecg.leadsOff;
  bool tempOK = tmp.sensorOK;
  bool bioOK  = bio.signalPresent;

  if (!ppgOK && !ecgOK && !tempOK)
  {
    hii.valid  = false;
    hii.status = "INSUFFICIENT DATA";
    return;
  }

  hii.ppgScore = ppgOK
    ? 1.0f - normalise((float)ppg.amplitude, 500.0f, 5000.0f)
    : 0.5f;

  hii.pttScore = ptt.valid
    ? 1.0f - normalise((float)ptt.value, 150.0f, 400.0f)
    : 0.5f;

  hii.tempScore = tempOK
    ? normalise(tmp.gradient, 0.0f, 3.0f)
    : 0.0f;

  hii.bioScore = bioOK
    ? normalise((float)abs(bio.deltaZ), 0.0f, 150.0f)
    : 0.0f;

  hii.index = (W_PPG  * hii.ppgScore)  +
              (W_PTT  * hii.pttScore)  +
              (W_TEMP * hii.tempScore) +
              (W_BIO  * hii.bioScore);

  hii.index  = constrain(hii.index, 0.0f, 1.0f);
  hii.valid  = true;

  if      (hii.index < 0.3f) hii.status = "STABLE";
  else if (hii.index < 0.6f) hii.status = "EARLY RISK";
  else                        hii.status = "CRITICAL";
}

/* ============================================================
   STRUCTURED 10-SECOND REPORT  (serial only, unchanged)
   ============================================================ */

void printReport()
{
  Serial.println();
  Serial.println("========================================");
  Serial.println("         SYSTEM REPORT  [10s]          ");
  Serial.println("========================================");

  Serial.print("  ECG       : ");
  if (ecg.leadsOff)
    Serial.println("ECG NOT DETECTED / LEADS OFF");
  else if (ecg.rrInterval == 0)
    Serial.println("Waiting for R-peak...");
  else
  {
    Serial.print("RR interval = ");
    Serial.print(ecg.rrInterval);
    Serial.println(" ms");
  }

  Serial.print("  PPG       : ");
  if (!ppgSensorOK)
    Serial.println("PPG NOT DETECTED (sensor missing)");
  else if (!ppg.fingerDetected)
    Serial.println("PPG NOT DETECTED (no finger)");
  else
  {
    Serial.print("Amplitude = ");
    Serial.println(ppg.amplitude);
  }

  Serial.print("  PTT       : ");
  if (ptt.valid)
  {
    Serial.print(ptt.value);
    Serial.println(" ms");
  }
  else
    Serial.println("N/A");

  Serial.print("  TEMP      : ");
  if (!tmp.sensorOK)
    Serial.println("TEMP SENSOR ERROR");
  else
  {
    Serial.print(tmp.temp1, 1);
    Serial.print(" C  /  ");
    Serial.print(tmp.temp2, 1);
    Serial.print(" C     gradient = ");
    Serial.print(tmp.gradient, 2);
    Serial.println(" C");
  }

  Serial.print("  BIO-Z     : ");
  if (!bio.signalPresent)
    Serial.println("BIOIMPEDANCE NO SIGNAL");
  else
  {
    Serial.print("deltaZ = ");
    Serial.println(bio.deltaZ);
  }

  Serial.println("----------------------------------------");

  if (!hii.valid)
    Serial.println("  HII       : INSUFFICIENT DATA");
  else
  {
    Serial.print("  HII index : ");
    Serial.println(hii.index, 3);
  }

  Serial.print("  STATUS    : ");
  Serial.println(hii.status);

  // show IP address in every report as a reminder
  if (WiFi.status() == WL_CONNECTED)
  {
    Serial.print("  DASHBOARD : http://");
    Serial.println(WiFi.localIP());
  }

  Serial.println("========================================");
  Serial.println();
}

/* ============================================================
   SETUP
   ============================================================ */

void setup()
{
  Serial.begin(115200);
  Wire.begin(21, 22);

  Serial.println("\n[BOOT] ESP32 Biomedical Monitor (WiFi) starting...\n");

  initECG();
  initPPG();
  initTemperature();
  initBioimpedance();
  initWiFi();
  initWebServer();

  Serial.println("\n[BOOT] All systems ready.\n");

  lastReport = millis();
}

/* ============================================================
   LOOP
   ============================================================ */

void loop()
{
  unsigned long now = millis();

  // ---- handle incoming HTTP requests (non-blocking) ----
  server.handleClient();

  // ---- fast continuous sensor updates ----
  updateECG(now);
  updatePPG(now);

  // ---- timed updates ----
  updateTemperature(now);
  updateBioimpedance(now);

  // ---- feature extraction ----
  computePTT();
  computeHII();

  // ---- push current readings into waveform buffer ----
  waveBuf.push(
    ecg.leadsOff ? 0 : ecg.rawValue,
    ppgSensorOK  ? (int)ppg.smoothIR : 0
  );

  // ---- Serial Plotter output (throttled to ~20/sec to avoid spam) ----
  static unsigned long lastPlot = 0;
  if (now - lastPlot >= 50)
  {
    lastPlot = now;
    Serial.print("ECG:");
    Serial.print(ecg.leadsOff ? 0 : ecg.rawValue);
    Serial.print(" PPG:");
    Serial.println(ppgSensorOK ? (int)ppg.smoothIR : 0);
  }

  // ---- 10-second structured report ----
  if (now - lastReport >= REPORT_INTERVAL_MS)
  {
    lastReport = now;
    printReport();
  }
}