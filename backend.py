from fastapi import FastAPI
from pydantic import BaseModel
import joblib
import numpy as np
import pandas as pd
import csv
import os
from datetime import datetime

from fastapi.middleware.cors import CORSMiddleware

class PatientData(BaseModel):
    HR: float
    HR_slope: float
    PTT: float
    PTT_slope: float
    PPG: float
    PPG_slope: float
    Imp: float
    Imp_slope: float
    Temp: float
    Temp_slope: float

class RecordData(PatientData):
    label: int
    session_id: str

app = FastAPI()
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

model = joblib.load("hemoguard_model.pkl")

@app.post("/predict")
def predict(data: PatientData):
    try:
        features = {
            "HR": data.HR,
            "HR_slope": data.HR_slope,
            "PTT": data.PTT,
            "PTT_slope": data.PTT_slope,
            "PPG": data.PPG,
            "PPG_slope": data.PPG_slope,
            "Imp": data.Imp,
            "Imp_slope": data.Imp_slope,
            "Temp": data.Temp,
            "Temp_slope": data.Temp_slope,
        }

        df = pd.DataFrame([features])

        prediction = model.predict(df)
        probability = model.predict_proba(df)

        return {
            "prediction": int(prediction[0]),
            "probability": probability[0].tolist(),
            "confidence": float(max(probability[0]))
        }

    except Exception as e:
        return {"error": str(e)}

@app.post("/record")
def record_data(data: RecordData):
    try:
        filename = "real_esp32_data.csv"
        file_exists = os.path.isfile(filename)
        
        with open(filename, mode='a', newline='') as f:
            writer = csv.writer(f)
            if not file_exists:
                writer.writerow(["timestamp", "session_id", "HR", "HR_slope", "PTT", "PTT_slope", "PPG", "PPG_slope", "Imp", "Imp_slope", "Temp", "Temp_slope", "label"])
            
            timestamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]
            writer.writerow([
                timestamp, data.session_id,
                data.HR, data.HR_slope, data.PTT, data.PTT_slope,
                data.PPG, data.PPG_slope, data.Imp, data.Imp_slope,
                data.Temp, data.Temp_slope, data.label
            ])
            
        return {"status": "success", "recorded": True}
    except Exception as e:
        return {"error": str(e)}
