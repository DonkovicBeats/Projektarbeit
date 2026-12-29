#include "esp_camera.h"
#include <WiFi.h>
#include <HTTPClient.h>
#include <ArduinoOTA.h>

// ---------- Konfiguration ----------
const char* WIFI_SSID    = "FRITZ!Box 7560 PS";
const char* WIFI_PASS    = "94753650340546116897";
const char* SERVER_URL   = "http://192.168.188.142/upload";  // IP des Raspberry Pi
const char* API_KEY      = "geheim123";                         // muss zu ESP_API_KEY in .env passen
const char* CAMERA_ID    = "cam1";
const char* OTA_PASSWORD = "ota-passwort";

const unsigned long INTERVAL_MS = 30UL * 60UL * 1000UL;  // alle 30 min ein Foto
const int MAX_RETRIES = 3;

// ---------- Pinbelegung AI-Thinker ----------
#define PWDN_GPIO_NUM   32
#define RESET_GPIO_NUM  -1
#define XCLK_GPIO_NUM    0
#define SIOD_GPIO_NUM   26
#define SIOC_GPIO_NUM   27
#define Y9_GPIO_NUM     35
#define Y8_GPIO_NUM     34
#define Y7_GPIO_NUM     39
#define Y6_GPIO_NUM     36
#define Y5_GPIO_NUM     21
#define Y4_GPIO_NUM     19
#define Y3_GPIO_NUM     18
#define Y2_GPIO_NUM      5
#define VSYNC_GPIO_NUM  25
#define HREF_GPIO_NUM   23
#define PCLK_GPIO_NUM   22

unsigned long lastShot = 0;
bool firstShot = true;
bool cameraOk  = false;

bool initCamera() {
  camera_config_t config = {};
  config.ledc_channel = LEDC_CHANNEL_0;
  config.ledc_timer   = LEDC_TIMER_0;
  config.pin_d0 = Y2_GPIO_NUM;  config.pin_d1 = Y3_GPIO_NUM;
  config.pin_d2 = Y4_GPIO_NUM;  config.pin_d3 = Y5_GPIO_NUM;
  config.pin_d4 = Y6_GPIO_NUM;  config.pin_d5 = Y7_GPIO_NUM;
  config.pin_d6 = Y8_GPIO_NUM;  config.pin_d7 = Y9_GPIO_NUM;
  config.pin_xclk     = XCLK_GPIO_NUM;
  config.pin_pclk     = PCLK_GPIO_NUM;
  config.pin_vsync    = VSYNC_GPIO_NUM;
  config.pin_href     = HREF_GPIO_NUM;
  config.pin_sccb_sda = SIOD_GPIO_NUM;
  config.pin_sccb_scl = SIOC_GPIO_NUM;
  config.pin_pwdn     = PWDN_GPIO_NUM;
  config.pin_reset    = RESET_GPIO_NUM;
  config.xclk_freq_hz = 20000000;
  config.pixel_format = PIXFORMAT_JPEG;
  config.frame_size   = FRAMESIZE_XGA;            // 1024x768
  config.jpeg_quality = 10;                       // 0-63, kleiner = besser
  config.fb_count     = 1;
  config.grab_mode    = CAMERA_GRAB_WHEN_EMPTY;
  config.fb_location  = psramFound() ? CAMERA_FB_IN_PSRAM : CAMERA_FB_IN_DRAM;

  if (esp_camera_init(&config) != ESP_OK) return false;

  sensor_t* s = esp_camera_sensor_get();
  s->set_whitebal(s, 1);       // automatischer Weißabgleich
  s->set_awb_gain(s, 1);
  s->set_exposure_ctrl(s, 1);  // automatische Belichtung
  s->set_gain_ctrl(s, 1);
  // s->set_vflip(s, 1);       // je nach Einbaulage
  // s->set_hmirror(s, 1);
  return true;
}

// Veraltete Frames verwerfen, dann ein frisches Bild holen
camera_fb_t* captureFresh() {
  for (int i = 0; i < 3; i++) {
    camera_fb_t* old = esp_camera_fb_get();
    if (old) esp_camera_fb_return(old);
    delay(100);
  }
  return esp_camera_fb_get();
}

bool sendPhoto() {
  camera_fb_t* fb = captureFresh();
  if (!fb) {
    Serial.println("Aufnahme fehlgeschlagen");
    return false;
  }

  bool ok = false;
  for (int attempt = 1; attempt <= MAX_RETRIES && !ok; attempt++) {
    HTTPClient http;
    http.begin(SERVER_URL);
    http.setTimeout(10000);
    http.addHeader("Content-Type", "image/jpeg");
    http.addHeader("X-Api-Key", API_KEY);
    http.addHeader("X-Camera-Id", CAMERA_ID);

    int code = http.POST(fb->buf, fb->len);
    http.end();

    Serial.printf("Versuch %d: HTTP %d (%u Bytes)\n", attempt, code, fb->len);
    ok = (code >= 200 && code < 300);   // Server antwortet mit 202
    if (!ok) delay(2000);
  }

  esp_camera_fb_return(fb);             // Speicher immer freigeben
  return ok;
}

void setupOTA() {
  ArduinoOTA.setHostname("esp32cam");
  ArduinoOTA.setPassword(OTA_PASSWORD);
  ArduinoOTA.onStart([]() { Serial.println("OTA startet..."); });
  ArduinoOTA.onEnd([]()   { Serial.println("\nOTA fertig"); });
  ArduinoOTA.onError([](ota_error_t e) { Serial.printf("OTA-Fehler [%u]\n", e); });
  ArduinoOTA.begin();
}

void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASS);

  unsigned long t0 = millis();
  while (WiFi.status() != WL_CONNECTED) {
    delay(500);
    Serial.print(".");
    if (millis() - t0 > 30000) ESP.restart();   // nach 30 s neu starten
  }
  Serial.println("\nWLAN verbunden: " + WiFi.localIP().toString());

  setupOTA();                       // vor der Kamera, damit OTA immer erreichbar ist
  cameraOk = initCamera();
  Serial.println(cameraOk ? "Kamera OK" : "Kamera-Init fehlgeschlagen");
}

void loop() {
  ArduinoOTA.handle();

  if (WiFi.status() != WL_CONNECTED) {
    delay(1000);                    // Auto-Reconnect arbeitet im Hintergrund
    return;
  }

  if (cameraOk && (firstShot || millis() - lastShot >= INTERVAL_MS)) {
    firstShot = false;
    lastShot  = millis();
    sendPhoto();
  }
}
