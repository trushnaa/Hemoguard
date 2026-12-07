#include <Wire.h>
#include "MAX30100.h"
#include <OneWire.h>
#include <DallasTemperature.h>
#include <math.h>

/* ---------------- PPG ---------------- */

MAX30100 sensor;

uint16_t ir, red;
uint16_t peakPPG = 0;
uint16_t valleyPPG = 65535;
uint16_t amplitude = 0;

bool rising = false;
unsigned long peakTime = 0;

/* ---------------- TEMPERATURE ---------------- */

#define ONE_WIRE_BUS 4

OneWire oneWire(ONE_WIRE_BUS);
DallasTemperature tempSensors(&oneWire);

float temp1, temp2;
float tempGradient = 0;

unsigned long lastTempRead = 0;

/* ---------------- ECG ---------------- */

#define ECG_PIN 34
#define LO_PLUS 32
#define LO_MINUS 33

int threshold = 2100;

int ecgValue = 0;
int prevValue = 0;

unsigned long rPeakTime = 0;
unsigned long prevRPeakTime = 0;
unsigned long rrInterval = 0;

/* ---------------- BIOIMPEDANCE ---------------- */

const int injectPin = 25;
const int sensePin = 35;

int baseline = 0;
int bioValue = 0;
int deltaZ = 0;

/* ---------------- PTT ---------------- */

unsigned long ptt = 0;

/* ---------------- HII ---------------- */

float HII = 0;
unsigned long lastPrint = 0;

void setup()
{
  Serial.begin(115200);

  pinMode(ECG_PIN, INPUT);
  pinMode(LO_PLUS, INPUT);
  pinMode(LO_MINUS, INPUT);

  Wire.begin(21,22);

  if(!sensor.begin())
  {
    Serial.println("MAX30100 not detected!");
    while(1);
  }

  sensor.setMode(MAX30100_MODE_SPO2_HR);
  sensor.setLedsCurrent(MAX30100_LED_CURR_7_6MA,
                        MAX30100_LED_CURR_7_6MA);

  tempSensors.begin();

  pinMode(injectPin, OUTPUT);

digitalWrite(injectPin, HIGH);

delay(2000);

  delay(2000);

  long sum = 0;

  for(int i=0;i<500;i++)
  {
    sum += analogRead(sensePin);
    delay(2);
  }

  baseline = sum / 500;
}

void loop()
{

/* ---------------- ECG ---------------- */

  if(!(digitalRead(LO_PLUS) || digitalRead(LO_MINUS)))
  {
    ecgValue = analogRead(ECG_PIN);

    if(ecgValue > threshold && prevValue <= threshold)
    {
      rPeakTime = millis();

      if(prevRPeakTime != 0)
        rrInterval = rPeakTime - prevRPeakTime;

      prevRPeakTime = rPeakTime;
    }

    prevValue = ecgValue;
  }

/* ---------------- PPG ---------------- */

sensor.update();

if(sensor.getRawValues(&ir,&red))
{
  static uint16_t prevIR = 0;

  // track valley continuously
  if(ir < valleyPPG)
  {
    valleyPPG = ir;
  }

  // detect rising edge
  if(ir > prevIR)
  {
    rising = true;
  }

  // detect peak
  if(ir < prevIR && rising)
  {
    peakPPG = prevIR;
    peakTime = millis();

    amplitude = peakPPG - valleyPPG;

    // reset valley for next beat
    valleyPPG = peakPPG;

    rising = false;
  }

  prevIR = ir;
}

      /* -------- PTT -------- */

      if(peakTime > rPeakTime)
        ptt = peakTime - rPeakTime;

      Serial.print("PTT: ");
      Serial.println(ptt);

      if(ptt > 250)
        Serial.println("PTT STATUS: NORMAL");

      else if(ptt > 150)
        Serial.println("PTT STATUS: BELOW NORMAL");

      else
        Serial.println("PTT STATUS: CRITICAL");
    }

    if(ir < valleyPPG)
      valleyPPG = ir;

    prevIR = ir;
  

/* ---------------- TEMPERATURE ---------------- */

  if(millis() - lastTempRead > 1000)
  {
    lastTempRead = millis();

    tempSensors.requestTemperatures();

    temp1 = tempSensors.getTempCByIndex(0);
    temp2 = tempSensors.getTempCByIndex(1);

    tempGradient = fabs(temp1 - temp2);
  }

/* ---------------- BIOIMPEDANCE ---------------- */

  bioValue = analogRead(sensePin);
  deltaZ = bioValue - baseline;

/* ---------------- HRV ---------------- */

  float HRV = rrInterval;

/* ---------------- NORMALIZATION ---------------- */

  float tempScore = constrain(tempGradient / 2.0,0,1);
  float bioScore = constrain(abs(deltaZ) / 100.0,0,1);
  float pttScore = constrain((250 - ptt) / 200.0,0,1);
  float hrvScore = constrain(abs(HRV - 800) / 400.0,0,1);
  float ppgScore = constrain((1000 - amplitude) / 1000.0,0,1);

/* ---------------- HII CALCULATION ---------------- */

  HII =
  (0.20 * tempScore) +
  (0.20 * bioScore) +
  (0.25 * pttScore) +
  (0.20 * hrvScore) +
  (0.15 * ppgScore);

/* ---------------- OUTPUT ---------------- */

if(millis() - lastPrint > 1000)   // print every 1 second
{
    lastPrint = millis();

    Serial.println("\n===== SYSTEM STATUS =====");

    Serial.print("Temp Gradient: ");
    Serial.println(tempGradient);

    Serial.print("Bioimpedance Change: ");
    Serial.println(deltaZ);

    Serial.print("PTT: ");
    Serial.println(ptt);

    Serial.print("HRV (RR): ");
    Serial.println(rrInterval);

    Serial.print("PPG Amplitude: ");
    Serial.println(amplitude);

    Serial.print("HII Index: ");
    Serial.println(HII);

    Serial.println("=========================\n");
      if(HII < 0.3)
    Serial.println("STATUS: NORMAL");

  else if(HII < 0.6)
    Serial.println("STATUS: MODERATE RISK");

  else
    Serial.println("STATUS: CRITICAL HEMODYNAMIC INSTABILITY");

  Serial.println("---------------------------------------");

  delay(10);
}
}