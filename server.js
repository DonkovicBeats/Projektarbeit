// server.js – Basilikum-Überwachung: Zeitplan, Snapshot, Verlauf, Gemini, Konsole
// Start: node server.js

import dotenv from "dotenv";
import express from "express";
import mqtt from "mqtt";
import readline from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync, writeFileSync } from "node:fs";
import { GoogleGenAI, Type } from "@google/genai";
//import SunCalc from "suncalc";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const SunCalc = require("suncalc");
import { saveSnapshot, getHistory, getRecentSnapshots } from "./db-handler.js";



// ════════════════════════════════════════════════════════════════════
// 1. EINSTELLUNGEN – liest die .env aus dem Projektordner
// ════════════════════════════════════════════════════════════════════

const PROJECT_DIR  = path.dirname(fileURLToPath(import.meta.url));
const CAPTURES_DIR = path.join(PROJECT_DIR, "captures");
dotenv.config({ path: path.join(PROJECT_DIR, ".env") });

// Bricht mit klarer Meldung ab, wenn ein Pflichtwert in der .env fehlt
function required(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`FEHLER: "${name}" fehlt in ${path.join(PROJECT_DIR, ".env")}`);
    process.exit(1);
  }
  return value;
}

const CFG = {
  geminiApiKey: required("GEMINI_API_KEY"),
  geminiModel:  required("GEMINI_MODEL"),
  mqttUrl:      process.env.MQTT_URL ?? "mqtt://localhost:1883",
  mqttUser:     required("MQTT_USER"),
  mqttPass:     required("MQTT_PASS"),
  uploadToken:  required("UPLOAD_TOKEN"),
  httpPort:     Number(process.env.HTTP_PORT ?? 3000),

  intervalMs:   Number(process.env.SNAPSHOT_INTERVAL_MIN ?? 120) * 60 * 1000,
  timeoutMs:    Number(process.env.SNAPSHOT_TIMEOUT_S ?? 30) * 1000,

  lat:          Number(required("LATITUDE")),
  lon:          Number(required("LONGITUDE")),
  dayOffsetMin: Number(process.env.DAY_OFFSET_MIN ?? 30),

  trendHours:   Number(process.env.TREND_HOURS ?? 24),

  plant: {
    species:  process.env.PLANT_SPECIES  ?? "nicht angegeben",
    stage:    process.env.PLANT_STAGE    ?? "unbekannt",
    location: process.env.PLANT_LOCATION ?? "nicht angegeben",
  },
};

const TOPIC_SNAPSHOT = "lab/snapshot";   // Server → beide ESPs
const TOPIC_SENSORS  = "lab/sensors";    // ESP32-S3 → Server

// Erwartete Sensorwerte und ihr plausibler Bereich
const SENSOR_FIELDS = {
  temp_c:            [-40, 85],
  humidity_pct:      [0, 100],
  soil_moisture_pct: [0, 100],
  soil_raw_mv:       [0, 3300],
};

mkdirSync(CAPTURES_DIR, { recursive: true });



// ════════════════════════════════════════════════════════════════════
// 2. MQTT – Befehl senden, Sensordaten empfangen
// ════════════════════════════════════════════════════════════════════

const mq = mqtt.connect(CFG.mqttUrl, {
  username: CFG.mqttUser,
  password: CFG.mqttPass,
});

mq.on("connect", () => {
  mq.subscribe(TOPIC_SENSORS, { qos: 1 });
  log(`MQTT verbunden, abonniert: ${TOPIC_SENSORS}`);
});

mq.on("error", (e) => log(`MQTT-Fehler: ${e.message}`));

mq.on("message", (topic, payload) => {
  if (topic === TOPIC_SENSORS) onSensorData(payload.toString());
});



// ════════════════════════════════════════════════════════════════════
// 3. HTTP – Bild-Upload der ESP32-CAM
// ════════════════════════════════════════════════════════════════════

const app = express();

app.post("/upload", express.raw({ type: "image/jpeg", limit: "5mb" }), (req, res) => {

  // Zugriffsschutz
  if (req.get("X-Auth-Token") !== CFG.uploadToken) return res.sendStatus(401);

  // Ist es wirklich ein JPEG? (beginnt immer mit den Bytes FF D8)
  const jpeg = req.body;
  if (!Buffer.isBuffer(jpeg) || jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
    return res.status(400).send("Kein JPEG");
  }

  // Gehört das Bild zum laufenden Snapshot, und erwartet dieser überhaupt ein Bild?
  const snapId = req.get("X-Snapshot-Id");
  if (!current || snapId !== current.id || !MODES[current.mode].image) {
    log(`Bild zu Snapshot "${snapId}" abgelehnt (kein passender Snapshot aktiv)`);
    return res.sendStatus(409);
  }

  // Foto nur auf die Platte schreiben, wenn diese Snapshot-Art speichert (nicht bei Taste g)
  if (MODES[current.mode].save) {
    current.imagePath = path.join(CAPTURES_DIR, `${current.id}.jpg`);
    writeFileSync(current.imagePath, jpeg);
  }
  current.image = jpeg;                          // im Arbeitsspeicher für Gemini
  res.sendStatus(200);                           // Kamera sofort freigeben

  log(`Bild erhalten (${(jpeg.length / 1024).toFixed(0)} KB)`);
  checkComplete();
});

//Von Web-UI Vorbereitung
const PUBLIC_DIR = path.join(PROJECT_DIR, "public");
app.use(express.json());
app.use(express.static(PUBLIC_DIR));
app.use("/captures", express.static(CAPTURES_DIR));

function formatRowForWeb(r) {
  let aiResult = null;
  if (r.result_json) {
    try { aiResult = JSON.parse(r.result_json); } catch {}
  }
  return {
    id:                r.id,
    snapshot_id:       r.snapshot_id,
    ts_utc:            r.ts_utc,
    trigger_source:    r.trigger_source,
    mode:              r.mode,
    is_test:           Boolean(r.is_test),
    image_url:         r.is_test
                         ? `/api/test-image?id=${encodeURIComponent(r.snapshot_id)}`
                         : (r.image_path ? `/captures/${path.basename(r.image_path)}` : null),
    temp_c:            r.temp_c,
    humidity_pct:      r.humidity_pct,
    soil_moisture_pct: r.soil_moisture_pct,
    soil_raw_mv:       r.soil_raw_mv,
    model:             r.model,
    health_status:     r.health_status,
    watering:          r.watering,
    urgency:           r.urgency,
    tokens_in:         r.tokens_in,
    tokens_out:        r.tokens_out,
    error:             r.error,
    ai:                aiResult,
  };
}

// Aktueller Systemstatus
app.get("/api/status", (req, res) => {
  const w = dayWindow();
  res.json({
    plant:          CFG.plant,
    mqtt_connected: mq.connected,
    active_snapshot: current
      ? { id: current.id, mode: current.mode, label: MODES[current.mode].label, started_at: current.startedAt.toISOString() }
      : null,
    next_run_at:    nextRunAt ? nextRunAt.toISOString() : null,
    is_daytime:     isDaytime(),
    day_window:     { start: w.start.toISOString(), end: w.end.toISOString() },
    has_test_run:   Boolean(lastTestRun),
  });
});

// Verlauf + ggf. letzter Testlauf (g)
app.get("/api/snapshots", (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500);
  const rows = getRecentSnapshots(limit).map(formatRowForWeb);
  res.json({
    snapshots: rows,
    test_run:  lastTestRun ? formatRowForWeb(lastTestRun) : null,
  });
});

// Bild des letzten ungespeicherten Testlaufs (Taste g)
app.get("/api/test-image", (req, res) => {
  if (!lastTestRun?.image_buffer) return res.sendStatus(404);
  res.set("Content-Type", "image/jpeg");
  res.set("Cache-Control", "no-store");
  res.send(lastTestRun.image_buffer);
});

// Manuellen Snapshot über das Web-UI auslösen
app.post("/api/trigger", (req, res) => {
  const mode = req.body?.mode;
  if (!MODES[mode]) return res.status(400).json({ error: "Unbekannter Modus" });
  if (current)      return res.status(409).json({ error: `Snapshot ${current.id} läuft noch` });
  if (!mq.connected) return res.status(503).json({ error: "MQTT nicht verbunden" });

  manualSnapshot(mode);
  res.status(202).json({ ok: true, id: current?.id, mode });
});

// Abgebrochene Uploads kurz melden statt langem Fehlertext
app.use((err, req, res, next) => {
  if (err.type === "request.aborted") {
    log(`Upload abgebrochen: nur ${err.received} von ${err.expected} Bytes empfangen`);
  } else {
    log(`HTTP-Fehler: ${err.message}`);
  }
  if (!res.headersSent) res.sendStatus(400);
});



// ════════════════════════════════════════════════════════════════════
// 4. SNAPSHOT-ABLAUF – starten, Teile sammeln, abschließen
// ════════════════════════════════════════════════════════════════════

// Die Snapshot-Arten und was jede tut:
//   image = Foto aufnehmen?   ai = Gemini fragen?   save = in Datenbank + captures/ speichern?
const MODES = {
  komplett:     { label: "Foto + Messung + Gemini + Speichern",     image: true,  ai: true,  save: true  },  // ENTER, tagsüber automatisch
  ki_test:      { label: "Foto + Messung + Gemini, OHNE Speichern", image: true,  ai: true,  save: false },  // g
  ohne_ki:      { label: "Foto + Messung + Speichern, ohne Gemini", image: true,  ai: false, save: true  },  // d
  nur_sensoren: { label: "nur Messung + Speichern",                 image: false, ai: false, save: true  },  // m, nachts automatisch
};

// Der gerade laufende Snapshot (der "Notizzettel"), oder null, wenn keiner läuft
let current = null;

// Rückgabe: true = gestartet, false = nicht möglich
function startSnapshot(source, mode) {
  if (current) {
    log(`Snapshot ${current.id} läuft noch – neuer Auslöser ignoriert`);
    return false;
  }
  if (!mq.connected) {
    log("MQTT nicht verbunden – Snapshot nicht möglich");
    return false;
  }

  const id = makeSnapshotId(new Date());

  current = {
    id, source, mode,
    startedAt: new Date(),
    image: null, imagePath: null,
    sensors: null,
    timer: setTimeout(onSnapshotTimeout, CFG.timeoutMs),
  };

  // Nachricht an beide ESPs (NICHT retained):
  //   "ID,flash"    → Kamera fotografiert mit Blitz, ESP32-S3 misst   (komplett, ki_test, ohne_ki)
  //   "ID,sensors"  → nur der ESP32-S3 misst                          (nur_sensoren)
  const message = MODES[mode].image ? `${id},flash` : `${id},sensors`;
  mq.publish(TOPIC_SNAPSHOT, message, { qos: 1 });

  log(`Snapshot ${id} gestartet (${source}, ${MODES[mode].label}) – warte …`);
  return true;
}

// Snapshot-ID aus Ortszeit, z. B. 20261210-141500
function makeSnapshotId(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-` +
         `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// Sensordaten vom ESP32-S3 kommen an
function onSensorData(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return log(`Ungültige Sensornachricht: ${text}`);
  }

  if (!current || data.snapshot_id !== current.id) {
    return log(`Sensordaten zu Snapshot "${data.snapshot_id}" ignoriert (kein passender Snapshot aktiv)`);
  }

  current.sensors = cleanSensors(data);
  log(`Sensordaten erhalten: ${formatSensors(current.sensors)}`);
  checkComplete();
}

// Jeden erwarteten Wert prüfen: fehlt er oder ist er unplausibel → null
function cleanSensors(data) {
  const out = {};
  for (const [name, [min, max]] of Object.entries(SENSOR_FIELDS)) {
    const v = data[name];
    const ok = typeof v === "number" && v >= min && v <= max;
    if (!ok && v != null) log(`Unplausibler Wert ignoriert: ${name} = ${v}`);
    out[name] = ok ? v : null;
  }
  return out;
}

// Ist alles da, was diese Snapshot-Art braucht? → abschließen
function checkComplete() {
  if (!current?.sensors) return;
  if (!MODES[current.mode].image || current.image) finishSnapshot(null);
}

// Wartezeit abgelaufen → mit dem abschließen, was da ist
function onSnapshotTimeout() {
  if (!current) return;
  const missing = [
    MODES[current.mode].image && !current.image && "Bild",
    !current.sensors && "Sensordaten",
  ].filter(Boolean).join(" und ");
  log(`Timeout nach ${CFG.timeoutMs / 1000} s: ${missing} nicht angekommen`);
  finishSnapshot(`${missing} fehlt`);
}

// Snapshot abschließen und zur Auswertung einreihen
function finishSnapshot(missing) {
  const snap = current;
  clearTimeout(snap.timer);
  current = null;                                // ab jetzt ist ein neuer Snapshot möglich
  enqueue(() => processSnapshot(snap, missing));
}



// ════════════════════════════════════════════════════════════════════
// 5. AUSWERTUNG – je nach Snapshot-Art Gemini fragen und/oder speichern
// ════════════════════════════════════════════════════════════════════

// Warteschlange: Auswertungen laufen nacheinander, nie gleichzeitig
let queue = Promise.resolve();
function enqueue(job) {
  queue = queue.then(job).catch((e) => log(`Fehler in der Auswertung: ${e.message}`));
}

// Speichert den letzten ungespeicherten Testlauf (Taste g) fürs Web-UI
let lastTestRun = null;

async function processSnapshot(snap, missing) {
  const m = MODES[snap.mode];

  const row = {
    snapshot_id:    snap.id,
    ts_utc:         snap.startedAt.toISOString(),
    trigger_source: snap.source,
    mode:           snap.mode,
    image_path:     snap.imagePath,
    ...(snap.sensors ?? {}),                     // temp_c, humidity_pct, soil_moisture_pct, soil_raw_mv
    error:          missing,
  };


  // Weg 1: Foto erwartet, aber nicht angekommen → keine KI; Messwerte nur speichern, wenn save
  if (m.image && !snap.image) {
    if (!m.save) return log(`Snapshot ${snap.id}: kein Bild – keine KI-Auswertung, nichts gespeichert`);
    const id = saveSnapshot(row);
    return log(`Eintrag #${id} gespeichert (ohne Bild, keine KI-Auswertung)`);
  }


  // Weg 2: ohne KI (Taste d, Taste m, nachts) → speichern, fertig
  if (!m.ai) {
    const id = saveSnapshot(row);
    return m.image
      ? printSaved(id, snap, row)
      : log(`Eintrag #${id} gespeichert (nur Messung): ${formatSensors(snap.sensors)}`);
  }


  // Weg 3: mit KI (ENTER, Taste g, tagsüber) → Verlauf holen, Gemini fragen, ggf. speichern
  const since = new Date(snap.startedAt.getTime() - CFG.trendHours * 60 * 60 * 1000);
  const history = getHistory(since.toISOString());   // wird nur GELESEN, auch bei Taste g

  row.model = CFG.geminiModel;

  try {
    log(`Sende Snapshot ${snap.id} an Gemini (mit ${history.length} Verlaufseinträgen) …`);
    const { result, rawText, usage } = await askGemini(snap, history);

    Object.assign(row, {
      health_status: result.health_status,
      watering:      result.watering,
      urgency:       result.urgency,
      result_json:   rawText,
      tokens_in:     usage.promptTokenCount ?? null,
      // Thinking-Tokens werden als Output abgerechnet → mitzählen
      tokens_out:    (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
    })
    // Speichert den letzten ungespeicherten Testlauf (Taste g) fürs Web-UI
    let lastTestRun = null;;

    const id = m.save ? saveSnapshot(row) : null;   // Taste g: id bleibt null
    if (!m.save) {
      lastTestRun = {
        ...row,
        id: null,
        is_test: true,
        image_buffer: snap.image,
      };
    }
    printResult(id, snap, result, row, history.length);

  } catch (e) {
    row.error = [missing, `Gemini: ${e.message}`].filter(Boolean).join("; ");
    if (!m.save) return log(`Gemini-Auswertung fehlgeschlagen (nicht gespeichert): ${e.message}`);
    const id = saveSnapshot(row);
    log(`Gemini-Auswertung fehlgeschlagen (Eintrag #${id}): ${e.message}`);
  }
}



// ════════════════════════════════════════════════════════════════════
// 6. GEMINI – Antwortformat, Auftragstext, Anfrage
// ════════════════════════════════════════════════════════════════════

const ai = new GoogleGenAI({ apiKey: CFG.geminiApiKey });

// Reihenfolge der Felder: erst beobachten und begründen, dann urteilen
const FIELD_ORDER = [
  "image_quality_ok", "plant_visible", "plant_identified", "confidence",
  "observations", "detected_issues", "sensor_assessment", "trend_assessment",
  "health_status", "watering", "urgency", "recommendation", "actions",
];

const RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    image_quality_ok:  { type: Type.BOOLEAN, description: "false, wenn das Foto zu dunkel, unscharf oder verdeckt ist" },
    plant_visible:     { type: Type.BOOLEAN, description: "true, wenn eine Pflanze erkennbar ist" },
    plant_identified:  { type: Type.STRING,  description: "Welche Pflanze ist zu sehen, passt sie zur Art, geschätzte Größe und Entwicklungsstand" },
    confidence:        { type: Type.NUMBER,  description: "Sicherheit der Gesamtbewertung, 0 bis 1" },
    observations:      { type: Type.STRING,  description: "Sichtbare Merkmale: Blattfarbe, Haltung, Flecken, Welke, Schädlinge, Neuaustrieb" },
    detected_issues:   { type: Type.ARRAY, items: { type: Type.STRING },
                         description: "Je Eintrag: Problem + sichtbarer Beleg. Leer, wenn nichts auffällt." },
    sensor_assessment: { type: Type.STRING,  description: "Bewertung jedes aktuellen Messwerts mit konkreten Zahlen" },
    trend_assessment:  { type: Type.STRING,  description: "Entwicklung im Verlauf: Bodenfeuchte-Tendenz, vermutetes Gießen, Veränderung gegenüber früheren Beobachtungen" },
    health_status:     { type: Type.STRING, enum: ["gesund", "leicht_gestresst", "krank", "kritisch", "unbekannt"] },
    watering:          { type: Type.STRING, enum: ["nicht_giessen", "beobachten", "giessen", "unbekannt"] },
    urgency:           { type: Type.STRING, enum: ["keine", "niedrig", "mittel", "hoch"] },
    recommendation:    { type: Type.STRING,  description: "Handlungsempfehlung, max. 3 Sätze, mit Bezug auf Bild, Messwerte UND Verlauf" },
    actions:           { type: Type.ARRAY, items: { type: Type.STRING }, description: "1–4 konkrete Maßnahmen" },
  },
  required: FIELD_ORDER,
  propertyOrdering: FIELD_ORDER,
};

// Verlauf als kurze, lesbare Liste für Gemini
function buildHistoryText(history) {
  if (!history.length) return "KEINE – es liegen noch keine früheren Einträge vor.";

  const fmt = (v, digits = 0) => (v == null ? "–" : v.toFixed(digits));
  const when = (iso) => new Date(iso).toLocaleString("de-DE", {
    weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
  });

  // Alle gespeicherten Messungen (Tag und Nacht, mit und ohne KI)
  const measurements = history.map((h) => {
    const ki = h.health_status ? ` | KI: ${h.health_status}, ${h.watering}` : "";
    return `- ${when(h.ts_utc)} | Temp ${fmt(h.temp_c, 1)} °C | Luft ${fmt(h.humidity_pct)} % | ` +
           `Boden ${fmt(h.soil_moisture_pct)} %${ki}`;
  });

  // Die letzten 3 Bildbeobachtungen der KI (gekürzt)
  const observations = history
    .filter((h) => h.observations)
    .slice(-3)
    .map((h) => `- ${when(h.ts_utc)}: ${h.observations.slice(0, 250)}`);

  let text = `Messungen (älteste zuerst):\n${measurements.join("\n")}`;
  if (observations.length) text += `\n\nFrühere Bildbeobachtungen:\n${observations.join("\n")}`;
  return text;
}

function buildPrompt(snap, history) {
  const s = snap.sensors;
  const sensorText = s
    ? JSON.stringify({
        temp_c:           s.temp_c,
        luftfeuchte_pct:  s.humidity_pct,
        bodenfeuchte_pct: s.soil_moisture_pct,
      }, null, 2)
    : "KEINE – der Sensor hat nicht rechtzeitig geantwortet.";

  const when = snap.startedAt.toLocaleString("de-DE", {
    weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit",
  });

  return `Du bist ein erfahrener Gärtner und bewertest den Zustand einer Pflanze.
Du erhältst DREI Eingaben:
  (A) ein aktuelles Foto der Pflanze (einfache 2-MP-Kamera, ESP32-CAM, feste Position),
  (B) Sensordaten, die im selben Moment gemessen wurden,
  (C) den Verlauf der letzten ${CFG.trendHours} Stunden (frühere Messungen und Bewertungen).

PFLANZE (Angaben des Besitzers):
- Art: ${CFG.plant.species}
- Wachstumsphase: ${CFG.plant.stage}
- Standort: ${CFG.plant.location}
Ist eine Angabe "unbekannt", schätze sie aus dem Bild.

AUFNAHME:
- Zeitpunkt: ${when} (Ortszeit Deutschland)
- Beleuchtung: Blitz-LED aus kurzer Distanz plus Tageslicht (Farben wirken heller und kühler,
  Glanzlichter auf Blättern sind normal)

AKTUELLE SENSORDATEN (B):
${sensorText}

Bedeutung der Sensordaten:
- temp_c: Lufttemperatur in °C (AHT20, Genauigkeit ±0,3 °C)
- luftfeuchte_pct: relative Luftfeuchte in % (AHT20, Genauigkeit ±2 %)
- bodenfeuchte_pct: RELATIVER Wert eines kapazitiven Sensors. 0 = Sensor an der Luft, 100 = Sensor im Wasser.
  Das ist KEIN exakter Wassergehalt. Grobe Orientierung (abhängig vom Substrat):
  unter 30 = trocken, 30–70 = feucht, über 80 = sehr nass.
- null = dieser einzelne Wert fehlt

VERLAUF (C):
${buildHistoryText(history)}

AUFGABEN:
1. Prüfe die Bildqualität und ob eine Pflanze sichtbar ist.
2. Beschreibe in observations, was du an der Pflanze SIEHST.
3. Liste in detected_issues erkennbare Probleme mit sichtbarem Beleg (z. B. "Chlorose: gelbe ältere Blätter").
4. Bewerte in sensor_assessment jeden aktuellen Messwert mit Zahlen im Vergleich zu den
   typischen Ansprüchen dieser Pflanzenart.
5. Bewerte in trend_assessment den Verlauf:
   - Wie entwickelt sich die Bodenfeuchte? Schätze grob, wann gegossen werden muss.
   - Steigt die Bodenfeuchte zwischen zwei Messungen um mehr als 15 Punkte, wurde vermutlich gegossen.
   - Vergleiche das aktuelle Bild mit den früheren Beobachtungen: besser, schlechter oder unverändert?
   - Nachts sinkt die Temperatur am Fenster, das ist normal. Für Basilikum sind Werte unter etwa 12 °C
     aber schädlich.
   - Einzelne Ausreißer nicht überbewerten. Ohne Verlauf: "keine Verlaufsdaten vorhanden".
6. health_status: Gesamturteil aus Bild, Messwerten und Verlauf.
7. watering: Entscheide vor allem anhand der Bodenfeuchte und ihrer Tendenz.
   WICHTIG: Welke Blätter bei FEUCHTER Erde deuten eher auf Staunässe oder Wurzelprobleme hin.
   Dann NICHT "giessen" empfehlen. Ohne Bodenfeuchtewert: "unbekannt" oder "beobachten".
8. Berücksichtige Tages- und Jahreszeit: Leichtes Hängen der Blätter in der Mittagswärme kann normal sein.
   Im Winter sind wenig Licht, kalte Fensterscheiben und trockene Heizungsluft typische Stressfaktoren.
9. recommendation und actions: konkret und für einen Hobbygärtner umsetzbar.

REGELN:
- Erfinde keine Probleme. Ist die Pflanze gesund, sag das.
- Ist das Bild unbrauchbar: image_quality_ok = false, health_status = "unbekannt", confidence niedrig.
- Fehlen die aktuellen Sensordaten: bewerte Bild und Verlauf und erwähne das in sensor_assessment.
- Weicht die sichtbare Pflanze deutlich von der angegebenen Art ab, erwähne das in plant_identified.
- Antworte auf Deutsch.`;
}

// EIN Request mit Bild UND Text (Auftrag + Sensordaten + Verlauf)
async function askGemini(snap, history) {
  const request = {
    model: CFG.geminiModel,
    contents: [{
      role: "user",
      parts: [
        { inlineData: { mimeType: "image/jpeg", data: snap.image.toString("base64") } },   // Teil 1: Bild
        { text: buildPrompt(snap, history) },                                               // Teil 2: Text
      ],
    }],
    config: {
      responseMimeType: "application/json",
      responseSchema: RESPONSE_SCHEMA,
      temperature: 0.2,
    },
  };

  const response = await withRetry(() => ai.models.generateContent(request));
  return {
    result:  JSON.parse(response.text),
    rawText: response.text,
    usage:   response.usageMetadata ?? {},
  };
}

// Wiederholt bei Netzwerkfehlern, 429 (Rate-Limit) und 5xx (Serverfehler): nach 2 s, 4 s, 8 s
async function withRetry(fn, maxAttempts = 4) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const status = e.status ?? 0;
      const retryable = status === 0 || status === 429 || status >= 500;
      if (!retryable || attempt >= maxAttempts) throw e;
      const waitMs = 2 ** attempt * 1000;
      log(`Gemini-Fehler (${status || "Netzwerk"}) – neuer Versuch in ${waitMs / 1000} s`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}



// ════════════════════════════════════════════════════════════════════
// 7. ZEITPLAN – alle X Minuten; tagsüber komplett, nachts nur Messung
// ════════════════════════════════════════════════════════════════════

let scheduleTimer = null;
let nextRunAt = null;

// Tagfenster: Sonnenaufgang + Abstand bis Sonnenuntergang − Abstand
function dayWindow(d = new Date()) {
  const sun = SunCalc.getTimes(d, CFG.lat, CFG.lon);
  const offset = CFG.dayOffsetMin * 60 * 1000;
  return {
    start: new Date(sun.sunrise.getTime() + offset),
    end:   new Date(sun.sunset.getTime() - offset),
  };
}

function isDaytime(d = new Date()) {
  const w = dayWindow(d);
  return d >= w.start && d < w.end;
}

// Startet den Timer neu
function scheduleNext() {
  clearTimeout(scheduleTimer);
  nextRunAt = new Date(Date.now() + CFG.intervalMs);
  scheduleTimer = setTimeout(onScheduleTimer, CFG.intervalMs);
  log(`Nächster automatischer Snapshot: ${nextRunAt.toLocaleString("de-DE")} ` +
      `(${isDaytime(nextRunAt) ? MODES.komplett.label : MODES.nur_sensoren.label})`);
}

function onScheduleTimer() {
  startSnapshot("auto", isDaytime() ? "komplett" : "nur_sensoren");
  scheduleNext();
}

// Manuell (ENTER, g, d, m): Timer wird nur zurückgesetzt, wenn
//   1. der Snapshot wirklich gestartet wurde UND
//   2. diese Art speichert (Taste g speichert nicht → Timer bleibt, keine Lücke im Verlauf)
// Soll auch g den Timer zurücksetzen: "&& MODES[mode].save" löschen.
function manualSnapshot(mode) {
  if (startSnapshot("manuell", mode) && MODES[mode].save) scheduleNext();
}



// ════════════════════════════════════════════════════════════════════
// 8. KONSOLENAUSGABE
// ════════════════════════════════════════════════════════════════════

function log(msg) {
  console.log(`[${new Date().toLocaleTimeString("de-DE")}] ${msg}`);
}

function formatSensors(s) {
  if (!s) return "keine Sensordaten";
  const f = (v, unit, digits = 1) => (v == null ? "–" : `${v.toFixed(digits)} ${unit}`);
  return `Temp ${f(s.temp_c, "°C")} · Luft ${f(s.humidity_pct, "%", 0)} · Boden ${f(s.soil_moisture_pct, "%", 0)}`;
}

function formatTime(d) {
  return d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
}

const HEALTH = {
  gesund:           "✔ GESUND",
  leicht_gestresst: "◐ LEICHT GESTRESST",
  krank:            "⚠ KRANK",
  kritisch:         "✖ KRITISCH",
  unbekannt:        "? UNBEKANNT",
};

const WATER = {
  nicht_giessen: "nicht gießen",
  beobachten:    "beobachten",
  giessen:       "JETZT GIESSEN",
  unbekannt:     "unbekannt",
};

// Ergebnisblock mit KI (ENTER, g, tagsüber automatisch). id = null → nicht gespeichert (Taste g)
function printResult(id, snap, r, row, historyCount) {
  const line = "═".repeat(70);
  const list = (arr) => (arr?.length ? arr.map((a) => `     • ${a}`).join("\n") : "     –");
  const saved = id != null;

  console.log(`
${line}
 SNAPSHOT ${saved ? "#" + id : "(TESTLAUF)"} · ${snap.id} · ${snap.source} · mit KI-Auswertung
${line}
 Sensoren        : ${formatSensors(snap.sensors)}
 Pflanze (KI)    : ${r.plant_identified}
 Konfidenz       : ${Math.round(r.confidence * 100)} %${r.image_quality_ok ? "" : "   ⚠ Bildqualität mangelhaft"}
 Zustand         : ${HEALTH[r.health_status] ?? r.health_status} · Dringlichkeit: ${r.urgency}
 Gießen          : ${WATER[r.watering] ?? r.watering}
 Beobachtung     : ${r.observations}
 Probleme        :
${list(r.detected_issues)}
 Sensorbewertung : ${r.sensor_assessment}
 Verlauf         : ${r.trend_assessment} (aus ${historyCount} Einträgen)
 Empfehlung      : ${r.recommendation}
 Maßnahmen       :
${list(r.actions)}${row.error ? `\n ⚠ Hinweis       : ${row.error}` : ""}
 Bild            : ${snap.imagePath ?? "nicht gespeichert (nur an Gemini gesendet)"}
 Datenbank       : ${saved ? "gespeichert" : "NICHT gespeichert (Taste g)"}
 Tokens          : ${row.tokens_in} in / ${row.tokens_out} out · ${row.model}
${line}`);
}

// Kurzer Block ohne KI (Taste d)
function printSaved(id, snap, row) {
  const line = "─".repeat(70);

  console.log(`
${line}
 SNAPSHOT #${id} · ${snap.id} · ${snap.source} · ohne KI-Auswertung
${line}
 Sensoren        : ${formatSensors(snap.sensors)}
 Bild            : ${snap.imagePath}
 Datenbank       : gespeichert (mode = ohne_ki)${row.error ? `\n ⚠ Hinweis       : ${row.error}` : ""}
${line}`);
}



// ════════════════════════════════════════════════════════════════════
// 9. TASTATURSTEUERUNG
// ════════════════════════════════════════════════════════════════════

const HELP = "ENTER = voller Snapshot | g = mit KI, ohne Speichern | d = ohne KI, mit Speichern | " +
             "m = nur Messung | s = Status | q = Beenden";

const rl = readline.createInterface({ input: process.stdin });

rl.on("line", (cmd) => {
  const c = cmd.trim().toLowerCase();

  if (c === "") {                               // nur ENTER
    manualSnapshot("komplett");

  } else if (c === "g") {
    manualSnapshot("ki_test");

  } else if (c === "d") {
    manualSnapshot("ohne_ki");

  } else if (c === "m") {
    manualSnapshot("nur_sensoren");

  } else if (c === "s") {
    const w = dayWindow();
    log(`Status: ${current ? `Snapshot ${current.id} läuft (${MODES[current.mode].label})` : "kein Snapshot aktiv"} · ` +
        `nächster automatischer: ${nextRunAt?.toLocaleString("de-DE") ?? "–"} · ` +
        `Tagfenster heute ${formatTime(w.start)}–${formatTime(w.end)} ` +
        `(jetzt ${isDaytime() ? "Tag → " + MODES.komplett.label : "Nacht → " + MODES.nur_sensoren.label})`);

  } else if (c === "q") {
    process.exit(0);

  } else {
    log(`Unbekannte Eingabe "${c}" – ${HELP}`);
  }
});



// ════════════════════════════════════════════════════════════════════
// 10. START
// ════════════════════════════════════════════════════════════════════

app.listen(CFG.httpPort, () => log(`HTTP-Server lauscht auf Port ${CFG.httpPort}`));

const today = dayWindow();
log(`Tagfenster heute: ${formatTime(today.start)}–${formatTime(today.end)} Uhr`);
scheduleNext();
log(HELP);
