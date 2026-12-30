// db-handler.js – alles rund um die Datenbank (data.db)
// saveSnapshot() schreibt eine Zeile, getHistory() liest den Verlauf.
// Kennt weder MQTT noch Gemini.

import Database from "better-sqlite3";
import path from "node:path";
import { fileURLToPath } from "node:url";



// ───────────── Datenbankdatei öffnen ─────────────
// data.db liegt immer neben dieser Datei, egal von wo "node" gestartet wird

const DB_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "data.db");
const db = new Database(DB_FILE);
db.pragma("journal_mode = WAL");     // erlaubt gleichzeitiges Lesen (später Weboberfläche)



// ───────────── Tabelle anlegen (passiert nur beim allerersten Start) ─────────────

db.exec(`
CREATE TABLE IF NOT EXISTS snapshots (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  snapshot_id       TEXT NOT NULL,   -- z. B. 20261210-141500
  ts_utc            TEXT NOT NULL,   -- Startzeit des Snapshots (UTC)
  trigger_source    TEXT NOT NULL,   -- auto | manuell
  mode              TEXT NOT NULL,   -- komplett (Foto + KI) | nur_sensoren
  image_path        TEXT,            -- NULL = kein Bild
  temp_c            REAL,            -- Lufttemperatur °C
  humidity_pct      REAL,            -- Luftfeuchte %
  soil_moisture_pct REAL,            -- Bodenfeuchte % (relativ)
  soil_raw_mv       INTEGER,         -- Rohwert Bodenfeuchte in mV
  model             TEXT,            -- verwendetes Gemini-Modell
  health_status     TEXT,            -- gesund | leicht_gestresst | krank | kritisch | unbekannt
  watering          TEXT,            -- nicht_giessen | beobachten | giessen | unbekannt
  urgency           TEXT,            -- keine | niedrig | mittel | hoch
  result_json       TEXT,            -- komplette Gemini-Antwort
  tokens_in         INTEGER,
  tokens_out        INTEGER,
  error             TEXT             -- Hinweis, wenn etwas fehlte oder schiefging
)`);



// ───────────── Speichern ─────────────
// Die Spaltenliste steht nur EINMAL hier. Daraus wird der INSERT-Befehl gebaut.

const COLUMNS = [
  "snapshot_id", "ts_utc", "trigger_source", "mode", "image_path",
  "temp_c", "humidity_pct", "soil_moisture_pct", "soil_raw_mv",
  "model", "health_status", "watering", "urgency",
  "result_json", "tokens_in", "tokens_out", "error",
];

const insertStmt = db.prepare(
  `INSERT INTO snapshots (${COLUMNS.join(", ")})
   VALUES (${COLUMNS.map((c) => "@" + c).join(", ")})`
);

// row = Objekt mit beliebig vielen der Spalten oben. Fehlende Werte werden zu NULL.
// Rückgabe: die laufende Nummer (id) der neuen Zeile
export function saveSnapshot(row) {
  const data = {};
  for (const c of COLUMNS) data[c] = row[c] ?? null;
  return insertStmt.run(data).lastInsertRowid;
}



// ───────────── Verlauf lesen ─────────────
// Alle Einträge seit sinceIso (UTC), älteste zuerst, höchstens 50.
// "observations" wird direkt aus der gespeicherten Gemini-Antwort gelesen.

const historyStmt = db.prepare(`
  SELECT ts_utc, mode, temp_c, humidity_pct, soil_moisture_pct,
         health_status, watering,
         json_extract(result_json, '$.observations') AS observations
  FROM snapshots
  WHERE ts_utc >= ?
  ORDER BY ts_utc DESC
  LIMIT 50
`);

export function getHistory(sinceIso) {
  return historyStmt.all(sinceIso).reverse();   // umdrehen → älteste zuerst
}

// ───────────── Verlauf für Weboberfläche ─────────────

const recentStmt = db.prepare(`
  SELECT id, snapshot_id, ts_utc, trigger_source, mode, image_path,
         temp_c, humidity_pct, soil_moisture_pct, soil_raw_mv,
         model, health_status, watering, urgency,
         result_json, tokens_in, tokens_out, error
  FROM snapshots
  ORDER BY ts_utc DESC
  LIMIT ?
`);

export function getRecentSnapshots(limit = 200) {
  return recentStmt.all(limit);
}

