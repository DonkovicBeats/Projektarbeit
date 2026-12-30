// esp32_cam.ino – wartet auf lab/snapshot, fotografiert mit Blitz, sendet das JPEG mit Snapshot-ID
#include "esp_camera.h"
#include <WiFi.h>
#include <PubSubClient.h>



// ───────────── Einstellungen ─────────────

const char* WIFI_SSID      = "Netzwerk Projektarbeit";
const char* WIFI_PASS      = "94753650340546116897";
const char* PI_IP      = "192.168.188.142";   // gleiche IP für MQTT UND Upload
const uint16_t HTTP_PORT   = 3000;
const char* MQTT_USER      = "esp-cam";
const char* MQTT_PASS      = "geheim123";
const char* MQTT_ID        = "esp32-cam";
const char* TOPIC_SNAPSHOT = "lab/snapshot";
const char* UPLOAD_TOKEN   = "3acf58e2e03e27098a53a038e8e2163e8584ed4b996001cd";               // = UPLOAD_TOKEN in .env
const uint32_t WIFI_TIMEOUT_MS = 20000;
const uint32_t FLASH_WARMUP_MS = 250;



// ───────────── AI-Thinker-Pinbelegung ─────────────

#define PWDN_GPIO_NUM  32
#define RESET_GPIO_NUM -1
#define XCLK_GPIO_NUM   0
#define SIOD_GPIO_NUM  26
#define SIOC_GPIO_NUM  27
#define Y9_GPIO_NUM    35
#define Y8_GPIO_NUM    34
#define Y7_GPIO_NUM    39
#define Y6_GPIO_NUM    36
#define Y5_GPIO_NUM    21
#define Y4_GPIO_NUM    19
#define Y3_GPIO_NUM    18
#define Y2_GPIO_NUM     5
#define VSYNC_GPIO_NUM 25
#define HREF_GPIO_NUM  23
#define PCLK_GPIO_NUM  22
#define FLASH_LED_PIN   4



// ───────────── Globale Objekte ─────────────

WiFiClient net;
PubSubClient mqtt(net);

char snapshotId[32]   = "";
bool captureRequested = false;
bool flashRequested   = false;



// ───────────── Kamera ─────────────

bool initCamera() {
  camera_config_t c = {};
  c.ledc_channel = LEDC_CHANNEL_0;
  c.ledc_timer   = LEDC_TIMER_0;
  c.pin_d0 = Y2_GPIO_NUM; c.pin_d1 = Y3_GPIO_NUM; c.pin_d2 = Y4_GPIO_NUM; c.pin_d3 = Y5_GPIO_NUM;
  c.pin_d4 = Y6_GPIO_NUM; c.pin_d5 = Y7_GPIO_NUM; c.pin_d6 = Y8_GPIO_NUM; c.pin_d7 = Y9_GPIO_NUM;
  c.pin_xclk = XCLK_GPIO_NUM;     c.pin_pclk = PCLK_GPIO_NUM;
  c.pin_vsync = VSYNC_GPIO_NUM;   c.pin_href = HREF_GPIO_NUM;
  c.pin_sccb_sda = SIOD_GPIO_NUM; c.pin_sccb_scl = SIOC_GPIO_NUM;
  c.pin_pwdn = PWDN_GPIO_NUM;     c.pin_reset = RESET_GPIO_NUM;
  c.xclk_freq_hz = 20000000;
  c.pixel_format = PIXFORMAT_JPEG;
  c.fb_count     = 1;
  c.grab_mode    = CAMERA_GRAB_WHEN_EMPTY;

  if (psramFound()) {
    c.frame_size   = FRAMESIZE_UXGA;   // 1600×1200
    c.jpeg_quality = 12;               // ca. 100–150 KB
    c.fb_location  = CAMERA_FB_IN_PSRAM;
  } else {
    Serial.println("WARNUNG: kein PSRAM → nur SVGA");
    c.frame_size   = FRAMESIZE_SVGA;
    c.jpeg_quality = 12;
    c.fb_location  = CAMERA_FB_IN_DRAM;
  }

  esp_err_t err = esp_camera_init(&c);
  if (err != ESP_OK) {
    Serial.printf("Kamera-Init fehlgeschlagen: 0x%x (%s)\n", err, esp_err_to_name(err));
    return false;
  }
  return true;
}



// ───────────── WLAN ─────────────

bool connectWiFi() {
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);                // kein Modem-Sleep → stabilere Uploads
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  Serial.print("WLAN verbinden");

  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED) {
    if (millis() - start > WIFI_TIMEOUT_MS) {
      Serial.printf("\nWLAN fehlgeschlagen, Status %d\n", WiFi.status());
      return false;
    }
    delay(500);
    Serial.print(".");
  }
  Serial.printf("\nWLAN verbunden: IP %s, RSSI %d dBm\n",
                WiFi.localIP().toString().c_str(), WiFi.RSSI());
  return true;
}



// ───────────── MQTT ─────────────
// "ID,flash"   → Foto mit Blitz
// "ID,sensors" → nur der ESP32-S3 misst, die Kamera macht NICHTS
// "ID"         → Foto ohne Blitz

void onMqtt(char* topic, byte* payload, unsigned int len) {
  unsigned int n = 0;
  while (n < len && n < sizeof(snapshotId) - 1 && payload[n] != ',') {
    snapshotId[n] = (char)payload[n];
    n++;
  }
  snapshotId[n] = '\0';

  // Reine Messung → keine Aufnahme
  if (len >= n + 8 && memcmp(payload + n, ",sensors", 8) == 0) {
    Serial.printf("Snapshot %s: nur Messung – keine Aufnahme\n", snapshotId);
    return;
  }

  flashRequested   = (len >= n + 6 && memcmp(payload + n, ",flash", 6) == 0);
  captureRequested = true;             // Aufnahme im loop(), nicht im Callback

  Serial.printf("Snapshot-Befehl empfangen: %s%s\n", snapshotId, flashRequested ? " (mit Blitz)" : "");
}

void ensureMqtt() {
  static unsigned long lastTry = 0;
  if (mqtt.connected() || millis() - lastTry < 3000) return;
  lastTry = millis();
  if (WiFi.status() != WL_CONNECTED) { Serial.println("WLAN getrennt – warte …"); return; }

  Serial.print("MQTT verbinden … ");
  if (mqtt.connect(MQTT_ID, MQTT_USER, MQTT_PASS)) {
    mqtt.subscribe(TOPIC_SNAPSHOT, 1);
    Serial.printf("ok, warte auf %s\n", TOPIC_SNAPSHOT);
  } else {
    Serial.printf("Fehler rc=%d (-2 = Broker nicht erreichbar, 4/5 = Login falsch)\n", mqtt.state());
  }
}



// ───────────── Upload in 4-KB-Stücken ─────────────
// Rückgabe: HTTP-Status (200 = ok) oder negativ (-10 kein Server, -11 abgebrochen, -12 keine Antwort)

int uploadJpeg(const uint8_t* data, size_t len) {
  static uint8_t chunk[4096];          // Puffer im internen RAM
  WiFiClient client;

  if (!client.connect(PI_IP, HTTP_PORT, 5000)) {
    Serial.println("Upload: Server nicht erreichbar");
    return -10;
  }

  client.printf("POST /upload HTTP/1.1\r\n"
                "Host: %s:%u\r\n"
                "Content-Type: image/jpeg\r\n"
                "Content-Length: %u\r\n"
                "X-Auth-Token: %s\r\n"
                "X-Snapshot-Id: %s\r\n"
                "Connection: close\r\n\r\n",
                PI_IP, HTTP_PORT, (unsigned)len, UPLOAD_TOKEN, snapshotId);

  size_t sent = 0;
  while (sent < len) {
    size_t n = min(sizeof(chunk), len - sent);
    memcpy(chunk, data + sent, n);
    size_t w = client.write(chunk, n);
    if (w == 0) {
      Serial.printf("Upload abgebrochen bei %u von %u Bytes\n", (unsigned)sent, (unsigned)len);
      client.stop();
      return -11;
    }
    sent += w;
  }

  // Antwort abwarten, erste Zeile z. B. "HTTP/1.1 200 OK"
  unsigned long start = millis();
  while (!client.available() && client.connected() && millis() - start < 10000) delay(10);
  if (!client.available()) {
    client.stop();
    return -12;
  }
  String status = client.readStringUntil('\n');
  client.stop();
  return status.substring(9, 12).toInt();
}



// ───────────── Aufnahme ─────────────

void captureAndUpload() {
  Serial.printf("Snapshot %s: Aufnahme %s …\n", snapshotId, flashRequested ? "mit Blitz" : "ohne Blitz");

  if (flashRequested) {
    digitalWrite(FLASH_LED_PIN, HIGH);
    delay(FLASH_WARMUP_MS);            // Belichtung nachregeln lassen
  }

  // Veraltete Frames verwerfen (wurden noch ohne Blitz belichtet)
  int discard = flashRequested ? 3 : 1;
  for (int i = 0; i < discard; i++) {
    camera_fb_t* old = esp_camera_fb_get();
    if (old) esp_camera_fb_return(old);
  }

  camera_fb_t* fb = esp_camera_fb_get();
  digitalWrite(FLASH_LED_PIN, LOW);    // Blitz aus, BEVOR das WLAN sendet
  if (!fb) { Serial.println("Aufnahme fehlgeschlagen"); return; }

  Serial.printf("Bild: %u Bytes, RSSI %d dBm, sende …\n", fb->len, WiFi.RSSI());
  int code = uploadJpeg(fb->buf, fb->len);
  if (code < 0) {
    Serial.println("Zweiter Versuch in 1 s …");
    delay(1000);
    code = uploadJpeg(fb->buf, fb->len);
  }
  Serial.printf("Upload-Ergebnis: %d (200 = ok, 401 = Token falsch, 409 = Snapshot abgelaufen)\n", code);
  esp_camera_fb_return(fb);
}



// ───────────── Start und Hauptschleife ─────────────

void setup() {
  Serial.begin(115200);
  delay(500);
  Serial.println("\n=== ESP32-CAM Start ===");

  if (!initCamera()) { delay(3000); ESP.restart(); }

  pinMode(FLASH_LED_PIN, OUTPUT);      // nach initCamera(), damit nichts überschrieben wird
  digitalWrite(FLASH_LED_PIN, LOW);

  if (!connectWiFi()) { Serial.println("Neustart in 5 s …"); delay(5000); ESP.restart(); }

  mqtt.setServer(PI_IP, 1883);
  mqtt.setCallback(onMqtt);
}

void loop() {
  ensureMqtt();
  mqtt.loop();

  if (captureRequested) {
    captureRequested = false;
    captureAndUpload();
  }
}
