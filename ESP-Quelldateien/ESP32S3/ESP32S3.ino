// esp32s3_sensoren.ino – misst NUR auf Befehl (lab/snapshot) und sendet an lab/sensors
#include <WiFi.h>
#include <Wire.h>
#include <PubSubClient.h>
#include <Adafruit_AHTX0.h>



// ───────────── Einstellungen ─────────────

const char* WIFI_SSID      = "Netzwerk Projektarbeit";
const char* WIFI_PASS      = "94753650340546116897";
const char* MQTT_HOST      = "192.168.188.142";   // IP des Pi (hostname -I)
const char* MQTT_USER      = "esp-sensor";
const char* MQTT_PASS      = "geheim123";
const char* MQTT_ID        = "esp32s3-sensoren";  // im Netz eindeutig
const char* TOPIC_SNAPSHOT = "lab/snapshot";
const char* TOPIC_SENSORS  = "lab/sensors";

const int PIN_SDA  = 8;
const int PIN_SCL  = 9;
const int PIN_SOIL = 4;                // ADC1 → funktioniert auch bei aktivem WLAN

// Kalibrierwerte in Millivolt (Abschnitt 6)
const int SOIL_DRY_MV = 2650;          // Sensor an der Luft
const int SOIL_WET_MV = 850;          // Sensor bis zur Linie im Wasser



// ───────────── Globale Objekte ─────────────

Adafruit_AHTX0 aht;
WiFiClient net;
PubSubClient mqtt(net);

bool ahtOk = false;
bool measureRequested = false;
char snapshotId[32] = "";



// ───────────── Befehl empfangen ─────────────
// Nachricht: "20261210-141500,flash" oder "20261210-141500,sensors"
// → ID = alles vor dem Komma

void onMqtt(char* topic, byte* payload, unsigned int len) {
  unsigned int n = 0;
  while (n < len && n < sizeof(snapshotId) - 1 && payload[n] != ',') {
    snapshotId[n] = (char)payload[n];
    n++;
  }
  snapshotId[n] = '\0';

  Serial.printf("Snapshot-Befehl empfangen: %s\n", snapshotId);
  measureRequested = true;             // Messung im loop(), nicht im Callback
}



// ───────────── Messen ─────────────

// 16 Messungen mitteln → ruhigerer Wert
int readSoilMv() {
  long sum = 0;
  for (int i = 0; i < 16; i++) {
    sum += analogReadMilliVolts(PIN_SOIL);
    delay(5);
  }
  return sum / 16;
}

void measureAndSend() {
  char temp[12] = "null", hum[12] = "null", soil[12] = "null";

  // Luft: Temperatur + Luftfeuchte
  if (!ahtOk) ahtOk = aht.begin(&Wire);
  if (ahtOk) {
    sensors_event_t h, t;
    if (aht.getEvent(&h, &t)) {
      snprintf(temp, sizeof(temp), "%.2f", t.temperature);
      snprintf(hum,  sizeof(hum),  "%.1f", h.relative_humidity);
    } else {
      ahtOk = false;
      Serial.println("AHT20 Lesefehler");
    }
  }

  // Boden: Rohwert in mV → Prozent (0 = Luft, 100 = Wasser)
  int mv = readSoilMv();
  if (mv > 300) {                      // darunter: Sensor vermutlich nicht angeschlossen
    float pct = (float)(SOIL_DRY_MV - mv) * 100.0f / (SOIL_DRY_MV - SOIL_WET_MV);
    pct = constrain(pct, 0.0f, 100.0f);
    snprintf(soil, sizeof(soil), "%.0f", pct);
  }

  // Senden – mit Snapshot-ID, NICHT retained
  char payload[192];
  snprintf(payload, sizeof(payload),
           "{\"snapshot_id\":\"%s\",\"temp_c\":%s,\"humidity_pct\":%s,"
           "\"soil_moisture_pct\":%s,\"soil_raw_mv\":%d}",
           snapshotId, temp, hum, soil, mv);

  bool ok = mqtt.publish(TOPIC_SENSORS, payload);
  Serial.printf("%s: %s\n", ok ? "Gesendet" : "Senden FEHLGESCHLAGEN", payload);
}



// ───────────── Verbindungen ─────────────

void connectWiFi() {
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  Serial.print("WLAN verbinden");
  while (WiFi.status() != WL_CONNECTED) {
    delay(500);
    Serial.print(".");
  }
  Serial.printf("\nWLAN verbunden: %s, RSSI %d dBm\n",
                WiFi.localIP().toString().c_str(), WiFi.RSSI());
}

// Nicht blockierend: höchstens alle 3 s ein Verbindungsversuch
void ensureMqtt() {
  static unsigned long lastTry = 0;
  if (mqtt.connected() || millis() - lastTry < 3000) return;
  lastTry = millis();

  Serial.print("MQTT verbinden … ");
  if (mqtt.connect(MQTT_ID, MQTT_USER, MQTT_PASS)) {
    mqtt.subscribe(TOPIC_SNAPSHOT, 1);
    Serial.printf("ok, warte auf %s\n", TOPIC_SNAPSHOT);
  } else {
    Serial.printf("Fehler rc=%d (-2 = Broker nicht erreichbar, 4/5 = Login falsch)\n", mqtt.state());
  }
}



// ───────────── Start und Hauptschleife ─────────────

void setup() {
  Serial.begin(115200);
  delay(1500);                         // Zeit für den USB-Monitor

  Wire.begin(PIN_SDA, PIN_SCL);
  ahtOk = aht.begin(&Wire);
  Serial.println(ahtOk ? "AHT20 bereit" : "AHT20 nicht gefunden – Verkabelung prüfen");

  connectWiFi();
  mqtt.setServer(MQTT_HOST, 1883);
  mqtt.setBufferSize(512);
  mqtt.setCallback(onMqtt);
}

void loop() {
  ensureMqtt();
  mqtt.loop();

  if (measureRequested) {
    measureRequested = false;
    measureAndSend();
  }
}
