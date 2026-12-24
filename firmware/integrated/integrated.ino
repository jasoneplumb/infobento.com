// InfoBento firmware — Phase 7 integrated build (reTerminal E1001, issue #173).
//
// One sketch, no secrets.h. Unifies the previously-separate phases:
//   * captive-portal provisioning (#39 / firmware/provisioning) — now also
//     captures the DEVICE ID, and stores ssid/pass/server/deviceid in NVS,
//   * deep-sleep dual-orientation pull + green-button flip (#160 / #165), driven
//     by the stored NVS config instead of compile-time secrets, and
//   * the resident factory-reset screen + two-white-button reset (#171 / #172).
//
// Boot flow (setup()):
//   not configured (no deviceid/ssid)  -> draw setup screen, AP mode + portal
//   configured, cold/timer wake        -> Wi-Fi -> GET /frames (X-Panel) -> draw -> sleep
//                                         (422 pair_code_not_device_id = Device ID is the
//                                          sticker's pair code -> draw wrong-code screen, #281;
//                                          422 unsupported_panel -> keep last frame, #288)
//   configured, green tap wake          -> flip cached orientation, radio off
//   configured, green held 5s           -> Wi-Fi -> unconditional GET /frames -> draw (#280)
//   configured, white-combo wake        -> factory reset (draw screen, wipe NVS)
//
// Reset: hold BOTH white buttons (GPIO4 + GPIO5) 5s — works awake (AP loop) and
// from deep sleep (ext1 wakes on GPIO4, then we poll for the 5s combo). Green =
// GPIO3 (configured: tap flips orientation, 5s hold pulls the latest config;
// AP mode: flips the reset screen).
//
// ⚠️ BENCH-MVP, NOT hardware-verified. Highest-risk item: reset-from-deep-sleep
// (ext1 GPIO3+GPIO4 + post-wake combo poll). Flash 8 MB:
//   arduino-cli compile -u -p /dev/cu.usbserial-XXXX \
//     --fqbn 'esp32:esp32:esp32s3:UploadSpeed=115200,FlashSize=8M,PartitionScheme=default_8MB' firmware/integrated

#include <WiFi.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <WebServer.h>
#include <DNSServer.h>
#include <SPI.h>
#include <esp_sleep.h>
#include <LittleFS.h>
#include <Preferences.h>
#include "driver/rtc_io.h"
#include "ib_tls.h"
#include "reset_screen.h"
#include "wrong_code_screen.h"

// ----- Panel (UC8179) + buttons --------------------------------------------
#define EPD_SCK_PIN 7
#define EPD_MOSI_PIN 9
#define EPD_CS_PIN 10
#define EPD_DC_PIN 11
#define EPD_RES_PIN 12
#define EPD_BUSY_PIN 13
#define EPD_W 800
#define EPD_H 480
#define IB_FRAME_LEN (EPD_W * EPD_H / 4)  // 96000
// Frame sequence (#352). A draw is eight refreshes (six after a flash clear):
//   1. take the old image back to white, without a flash: three passes of white drive on its
//      pixels, nested by shade, last shade first (UNSHADE_STEP_FRAMES);
//   2. clear every pixel to white (CLEAR_FRAMES);
//   3. drive the dark gray and black pixels of the new image to black (BLACK_FRAMES);
//   4. pull the dark gray back toward white (IB_RET1 frames of white drive); black is left alone;
//   5. drive the black pixels alone for BLACK_EXTRA_FRAMES more, so black is deeper than the dark gray
//      pass alone would make it without the dark gray landing darker too;
//   6. darken the light gray pixels from white, as the pass-by-pass render did (LIGHT_FRAMES).
// Dark gray so comes back from black, which keeps it clearly apart from black; light gray stays
// where it was and stays visible as small text. No refresh drives a pixel it does not need to.
// The stock clear, with its flash, replaces step 1 only when the panel's content is unknown
// (any reset, a failed draw, no saved copy) and when the user forces a refresh (green held
// 5 s), which is how to remove accumulated ghosting. IB_SHADE_REFRESH 0 = original single pass.
#define IB_SHADE_REFRESH 1
// Bench (#324, #352): enable one without editing the source, then photograph the panel in
// portrait with the bezel in frame:
//   arduino-cli compile ... --build-property "compiler.cpp.extra_flags=-DIB_TEST_BARS=1"
// 1 = four vertical bars, white | light gray | dark gray | black, through the normal drawFrame path.
// 12 = light gray calibration: the four bars in four strips, the light gray darkened by 1 to 4
//      frames from white, to pick LIGHT_FRAMES.
// 13 = the bars, two minutes for a photo, then four horizontal bands drawn over them: each new tone
//      over each old one, which is the ghosting of the sequence.
// Overrides: IB_CLEAR_FRAMES, IB_BLACK_FRAMES, IB_RET1 (dark gray pull-back), IB_BLACK_EXTRA, IB_LIGHT_FRAMES.
#ifndef IB_TEST_BARS
#define IB_TEST_BARS 0
#endif
// Declared on every /frames pull as X-Panel, so the server renders to this
// panel's size rather than the config's width/height (#288).
#define IB_STR2(x) #x
#define IB_STR(x) IB_STR2(x)
#define IB_PANEL IB_STR(EPD_W) "x" IB_STR(EPD_H)  // "800x480"

#define GREEN_BTN_GPIO 3    // tap: orientation flip / 5s hold: pull now (dashboard); reset-screen flip (AP)
#define WHITE_BTN_R_GPIO 4  // right white — the only ext1 wake-capable white button
#define WHITE_BTN_L_GPIO 5  // left white
#define LONG_PRESS_MS 5000             // shared by both long-press gestures, so they stay in step
#define RESET_HOLD_MS LONG_PRESS_MS    // both white held this long -> factory reset
#define REFRESH_HOLD_MS LONG_PRESS_MS  // green held this long -> pull the latest config now (#280)
#define REFRESH_RELEASE_WAIT_MS 10000  // max wait for green release before re-arming ext1
#define REARM_SLEEP_MAX_SECONDS 300    // longest sleep while a button is left disarmed (held/stuck)

#define ORIENT_FILE "/frames.bin"
#define ORIENT_TMP "/frames.tmp"
#define SHOWN_FILE "/shown.bin"  // copy of the frame on the panel, renderer levels
#define SHOWN_OLD "/shown.old"   // SHOWN_FILE while a draw is replacing it
#define ORIENT_LANDSCAPE 0
#define ORIENT_PORTRAIT 1

#define DNS_PORT 53
#define HTTP_PORT 80
#define JOIN_TIMEOUT_MS 15000
#define IB_SLEEP_SECONDS 28800  // 8h production default; server X-Refresh-Interval overrides

static const char* NVS_NAMESPACE = "infobento";
static const char* DEFAULT_SERVER = "https://www.infobento.com";

// ----- persisted across deep sleep (RTC slow memory) -----
RTC_DATA_ATTR char g_lastModified[48] = {0};
RTC_DATA_ATTR char g_etag[48] = {0};  // size-scoped validator; preferred over Last-Modified
RTC_DATA_ATTR uint32_t g_bootCount = 0;
RTC_DATA_ATTR uint32_t g_sleepSeconds = 0;
RTC_DATA_ATTR uint8_t g_orientation = ORIENT_LANDSCAPE;
// Panel shows the wrong-code screen (#281). RTC memory, so it survives deep sleep;
// cleared by a cold boot, a factory reset (clearConfig) or a successful 200 pull.
RTC_DATA_ATTR bool g_wrongCodeShown = false;
// The saved copy (SHOWN_FILE) matches what the panel shows, so a draw may clear
// without the flash. RTC memory: survives deep sleep, lost on any reset.
RTC_DATA_ATTR bool g_shownKnown = false;

// ----- runtime config (loaded from NVS in setup) -----
Preferences g_prefs;
String g_ssid, g_pass, g_server, g_deviceid;
bool g_provisioned = false;

DNSServer dns;
WebServer server(HTTP_PORT);
const IPAddress AP_IP(192, 168, 4, 1);
const IPAddress AP_MASK(255, 255, 255, 0);
static bool g_apMode = false;
static bool g_comboDown = false;
static unsigned long g_comboStart = 0;
static bool g_greenDown = false;

SPIClass hspi(HSPI);
SPISettings spiSet(2000000, MSBFIRST, SPI_MODE0);
static uint8_t* g_fb = nullptr;

// ----- vendored UC8179 grayscale driver (identical to firmware/orientation) -----
static const uint8_t LUT_VCOM_GRAY[] = {
  0x00,0x00,0x06,0x08,0x07,0x01, 0x00,0x06,0x0A,0x0B,0x0A,0x01,
  0x00,0x03,0x03,0x00,0x00,0x03, 0x00,0x05,0x09,0x06,0x06,0x01,
  0x00,0x02,0x02,0x0A,0x0A,0x01, 0x00,0x0A,0x11,0x06,0x07,0x01,
  0x00,0x02,0x01,0x02,0x01,0x01 };
static const uint8_t LUT_WW_GRAY[] = {
  0x15,0x00,0x06,0x08,0x07,0x01, 0x54,0x06,0x0A,0x0B,0x0A,0x01,
  0x90,0x03,0x03,0x00,0x00,0x03, 0x2A,0x05,0x09,0x06,0x06,0x01,
  0xAA,0x02,0x02,0x0A,0x0A,0x01, 0x00,0x0A,0x11,0x06,0x07,0x01,
  0x28,0x02,0x01,0x02,0x01,0x01 };
static const uint8_t LUT_KW_GRAY[] = {
  0x2A,0x00,0x06,0x08,0x07,0x01, 0x59,0x06,0x0A,0x0B,0x0A,0x01,
  0x90,0x03,0x03,0x00,0x00,0x03, 0x5A,0x05,0x09,0x06,0x06,0x01,
  0xA8,0x02,0x02,0x0A,0x0A,0x01, 0x45,0x0A,0x11,0x06,0x07,0x01,
  0xA8,0x02,0x01,0x02,0x01,0x01 };
static const uint8_t LUT_WK_GRAY[] = {
  0x16,0x00,0x06,0x08,0x07,0x01, 0xA0,0x06,0x0A,0x0B,0x0A,0x01,
  0x90,0x03,0x03,0x00,0x00,0x03, 0x99,0x05,0x09,0x06,0x06,0x01,
  0xA0,0x02,0x02,0x0A,0x0A,0x01, 0x40,0x0A,0x11,0x06,0x07,0x01,
  0x20,0x02,0x01,0x02,0x01,0x01 };
static const uint8_t LUT_KK_GRAY[] = {
  0x26,0x00,0x06,0x08,0x07,0x01, 0x6A,0x06,0x0A,0x0B,0x0A,0x01,
  0x90,0x03,0x03,0x00,0x00,0x03, 0x65,0x05,0x09,0x06,0x06,0x01,
  0x50,0x02,0x02,0x0A,0x0A,0x01, 0x10,0x0A,0x11,0x06,0x07,0x01,
  0x10,0x02,0x01,0x02,0x01,0x01 };
static const uint8_t CMD_USER_GRAY[] = { 0x17,0x3F,0x3F,0x07,0x06,0x12 };
#define GRAY_LUT_LEN sizeof(LUT_WW_GRAY)  // 7 states x 6 bytes
static_assert(sizeof(LUT_VCOM_GRAY) == GRAY_LUT_LEN && sizeof(LUT_KW_GRAY) == GRAY_LUT_LEN &&
              sizeof(LUT_WK_GRAY) == GRAY_LUT_LEN && sizeof(LUT_KK_GRAY) == GRAY_LUT_LEN,
              "gray LUTs must share one length");
static_assert(sizeof(LUT_WW_GRAY) % 6 == 0, "gray LUT must be whole 6-byte states");
// Frames of white drive in each reverse pass: light gray, then dark gray, then black. A pixel's
// reverse is the sum of the steps it gets (light gray 1, dark gray 1+2, black 1+2+3), so the
// totals are 6 / 14 / 31 frames. Longer than a darken of the same shade would need: the short
// ones left both grays visible on the E1001.
static constexpr uint8_t UNSHADE_STEP_FRAMES[] = { 6, 8, 17 };
static_assert(sizeof(UNSHADE_STEP_FRAMES) == 3, "one reverse step per shade above white");
static_assert(UNSHADE_STEP_FRAMES[0] > 0 && UNSHADE_STEP_FRAMES[1] > 0 && UNSHADE_STEP_FRAMES[2] > 0,
              "every reverse step needs at least one frame");

// Returns false if the panel was still BUSY at the timeout.
bool checkBusy(uint16_t timeoutMs = 10000) {
  delay(10);
  unsigned long t0 = millis();
  while (!digitalRead(EPD_BUSY_PIN)) {
    if (millis() - t0 > timeoutMs) { Serial.println("[IB] WARN: BUSY timeout"); return false; }
    delay(10);
  }
  return true;
}
void writeCommand(uint8_t c) {
  hspi.beginTransaction(spiSet);
  digitalWrite(EPD_DC_PIN, LOW); digitalWrite(EPD_CS_PIN, LOW);
  hspi.transfer(c);
  digitalWrite(EPD_CS_PIN, HIGH); digitalWrite(EPD_DC_PIN, HIGH);
  hspi.endTransaction();
}
void writeData(uint8_t d) {
  hspi.beginTransaction(spiSet);
  digitalWrite(EPD_CS_PIN, LOW); hspi.transfer(d); digitalWrite(EPD_CS_PIN, HIGH);
  hspi.endTransaction();
}
void initGrayMode() {
  digitalWrite(EPD_RES_PIN, LOW); delay(10); digitalWrite(EPD_RES_PIN, HIGH); delay(10); checkBusy();
  writeCommand(0x01); writeData(0x07);
  writeData(CMD_USER_GRAY[0]); writeData(CMD_USER_GRAY[1]); writeData(CMD_USER_GRAY[2]); writeData(CMD_USER_GRAY[3]);
  writeCommand(0x30); writeData(CMD_USER_GRAY[4]);
  writeCommand(0x82); writeData(CMD_USER_GRAY[5]);
  writeCommand(0x06); writeData(0x27); writeData(0x27); writeData(0x28); writeData(0x17);
  writeCommand(0x04); delay(100); checkBusy();
  writeCommand(0x00); writeData(0x3F);
  writeCommand(0xE3); writeData(0x88);
  writeCommand(0x50); writeData(0x10); writeData(0x07);
  writeCommand(0x52); writeData(0x00);
  writeCommand(0x61); writeData(EPD_W>>8); writeData(EPD_W&0xFF); writeData(EPD_H>>8); writeData(EPD_H&0xFF);
}

void writeLUT(uint8_t c, const uint8_t* l) {
  writeCommand(c);
  for (uint16_t i = 0; i < GRAY_LUT_LEN; i++) writeData(l[i]);
}
// Returns false on a BUSY timeout after any LUT write.
bool loadGrayLUTs() {
  writeLUT(0x20, LUT_VCOM_GRAY); if (!checkBusy()) return false;
  writeLUT(0x21, LUT_WW_GRAY); if (!checkBusy()) return false;
  writeLUT(0x22, LUT_KW_GRAY); if (!checkBusy()) return false;
  writeLUT(0x23, LUT_WK_GRAY); if (!checkBusy()) return false;
  writeLUT(0x24, LUT_KK_GRAY); return checkBusy();
}

// Darken waveform: one state in the stock 6-byte format
//   [level-select, TP_A, TP_B, TP_C, TP_D, repeat]   (TP_* in frames; 0 = skip)
// with the rest of the LUT zeroed (the controller stops at the first empty
// state, so state 0 must carry it; #307 found this on the bench). The select byte
// holds two bits per phase (A..D): 01 = drive toward black, 00 = hold. 0x55 sets
// all four phases to drive, which is not the stock KK pattern (its last state is
// 0x10, phase C only); only TP_A is non-zero here, so the other phases last 0
// frames and the bit order does not matter. Bench-verified on the E1001 (#324):
// passes 2-4 darken.
#define LUT_DRIVE_BLACK 0x55
// 10 per phase, the opposite drive. Not taken from a datasheet: bench-observed on
// the E1001 (UC8179) to lift pixels toward white.
#define LUT_DRIVE_WHITE 0xAA
#define LUT_HOLD 0x00
void writeStepLUT(uint8_t c, uint8_t select, uint8_t frames) {
  writeCommand(c);
  for (uint16_t i = 0; i < GRAY_LUT_LEN; i++) {
    uint8_t d = 0x00;
    if (i == 0) d = select;
    else if (i == 1) d = frames;  // TP_A
    else if (i == 5) d = 0x01;    // repeat: 1, as in the stock states, so TP_A is the whole drive time
    writeData(d);
  }
}
// Only the KK slot (level 3) drives, with the given select; the WW, KW and WK
// slots and VCOM hold for the same time. Returns false on a BUSY timeout after
// any LUT write.
bool loadStepLUTs(uint8_t select, uint8_t frames) {
  writeStepLUT(0x20, LUT_HOLD, frames); if (!checkBusy()) return false;
  writeStepLUT(0x21, LUT_HOLD, frames); if (!checkBusy()) return false;
  writeStepLUT(0x22, LUT_HOLD, frames); if (!checkBusy()) return false;
  writeStepLUT(0x23, LUT_HOLD, frames); if (!checkBusy()) return false;
  writeStepLUT(0x24, select, frames); return checkBusy();
}

// Gray levels: 0 = white, 1 = light gray, 2 = dark gray, 3 = black.
#define GRAY_WHITE 0
#define GRAY_BLACK 3
// What uploadFrame sends for each pixel, given its renderer level.
#define UPLOAD_LEVELS 0xFF  // its own level: the single-pass refresh
// Any other value is a mask threshold: a pixel at that level or darker goes to
// the KK slot (GRAY_BLACK), the rest to WW (GRAY_WHITE) (see uploadRange). A threshold
// above GRAY_BLACK gives a blank frame.
#define UPLOAD_BLANK (GRAY_BLACK + 1)
// A mask upload: a pixel goes to the KK slot (both planes set: it is driven) when lo <= level <= hi,
// and only in rows [row0, row1); every other pixel to WW (held). fb and `saved` as in uploadFrame.
bool uploadRange(const uint8_t* fb, uint8_t lo, uint8_t hi, File* saved = nullptr, uint16_t row0 = 0, uint16_t row1 = EPD_H) {
  if (!fb && !saved) return false;  // nothing to read the levels from
  const uint32_t bpr = EPD_W / 4;
  uint8_t rowBuf[EPD_W / 4];
  for (uint8_t plane = 0; plane < 2; plane++) {
    if (saved && !saved->seek(0)) return false;
    writeCommand(plane == 0 ? 0x10 : 0x13);
    hspi.beginTransaction(spiSet); digitalWrite(EPD_CS_PIN, LOW);
    for (uint16_t row = 0; row < EPD_H; row++) {
      const uint8_t* rp;
      if (saved) {
        if (saved->read(rowBuf, bpr) != bpr) { digitalWrite(EPD_CS_PIN, HIGH); hspi.endTransaction(); return false; }
        for (uint32_t i = 0; i < bpr; i++) rowBuf[i] = ~rowBuf[i];
        rp = rowBuf;
      } else {
        rp = fb + uint32_t(row) * bpr;
      }
      const bool inRows = row >= row0 && row < row1;
      for (uint16_t c8 = 0; c8 < EPD_W/8; c8++) {
        uint8_t out = 0;
        for (uint8_t b = 0; b < 8; b++) {
          uint16_t px = c8*8 + b;
          uint8_t sh = (3 - (px & 3)) * 2;
          uint8_t gray = 3 - ((rp[px/4] >> sh) & 0x03);
          if (inRows && gray >= lo && gray <= hi) out |= (0x80 >> b);  // both planes set: the KK slot
        }
        hspi.transfer(out);
      }
    }
    digitalWrite(EPD_CS_PIN, HIGH); hspi.endTransaction();
  }
  return true;
}
// fb is the panel canvas, already NOT-ed by drawFrame. With `saved` (a frame file
// in renderer levels) the rows are streamed from it, NOT-ed here, and fb is unused:
// the whole frame never has to fit in RAM next to g_fb. Returns false if `saved`
// cannot be rewound or a row of it cannot be read (the upload is abandoned).
bool uploadFrame(const uint8_t* fb, uint8_t threshold, File* saved = nullptr) {
  if (threshold != UPLOAD_LEVELS) return uploadRange(fb, threshold, GRAY_BLACK, saved);
  const uint32_t bpr = EPD_W / 4;
  uint8_t rowBuf[EPD_W / 4];
  for (uint8_t plane = 0; plane < 2; plane++) {
    if (saved && !saved->seek(0)) return false;
    writeCommand(plane == 0 ? 0x10 : 0x13);
    hspi.beginTransaction(spiSet); digitalWrite(EPD_CS_PIN, LOW);
    for (uint16_t row = 0; row < EPD_H; row++) {
      const uint8_t* rp;
      if (saved) {
        if (saved->read(rowBuf, bpr) != bpr) {
          digitalWrite(EPD_CS_PIN, HIGH); hspi.endTransaction();
          return false;
        }
        for (uint32_t i = 0; i < bpr; i++) rowBuf[i] = ~rowBuf[i];
        rp = rowBuf;
      } else {
        rp = fb + uint32_t(row) * bpr;
      }
      for (uint16_t c8 = 0; c8 < EPD_W/8; c8++) {
        uint8_t out = 0;
        for (uint8_t b = 0; b < 8; b++) {
          uint16_t px = c8*8 + b;
          uint8_t sh = (3 - (px & 3)) * 2;
          uint8_t gray = 3 - ((rp[px/4] >> sh) & 0x03);  // undoes drawFrame's NOT: the renderer's level
          uint8_t want = (plane == 0) ? (gray & 0x01) : (gray & 0x02);
          if (want) out |= (0x80 >> b);
        }
        hspi.transfer(out);
      }
    }
    digitalWrite(EPD_CS_PIN, HIGH); hspi.endTransaction();
  }
  return true;
}
bool refreshDisplay() { writeCommand(0x12); delay(100); return checkBusy(); }
// Wait for BUSY low before power-off too: an aborted refresh can get here mid-waveform.
void sleepDisplay() { checkBusy(); writeCommand(0x02); checkBusy(); writeCommand(0x07); writeData(0xA5); }

#if IB_SHADE_REFRESH
// One reverse pass: white drive on the pixels of the saved frame (streamed from flash) at
// `shade` or darker, for that shade's UNSHADE_STEP_FRAMES.
bool unshadeStep(File& saved, int shade) {
  if (!loadStepLUTs(LUT_DRIVE_WHITE, UNSHADE_STEP_FRAMES[shade - GRAY_WHITE - 1])) return false;
  if (!uploadFrame(nullptr, (uint8_t)shade, &saved)) return false;
  return refreshDisplay();
}
// The stock waveform on a blank frame: the full clear, with its flash.
bool flashClear() {
  if (!loadGrayLUTs()) return false;
  if (!uploadFrame(g_fb, UPLOAD_BLANK)) return false;
  return refreshDisplay();
}
// Undo the frame now on the panel (the saved copy, streamed from flash): white drive on its
// pixels, last shade first.
bool unshade(File& shown) {
  for (int shade = GRAY_BLACK; shade > GRAY_WHITE; shade--) {
    if (!unshadeStep(shown, shade)) {
      Serial.printf("[IB] WARN: unshade %d failed (BUSY timeout or unreadable saved frame)\n", shade);
      return false;
    }
    Serial.printf("[IB] unshade %d\n", shade);
  }
  return true;
}
// The frame sequence (see the header). Frames of drive in the clear to white and in the black
// pass; IB_RET1 is the dark gray's pull-back (2 frames land it about .7 of the way from white to
// black) and LIGHT_FRAMES the light gray's darken (IB_TEST_BARS=12 tries 1 to 4 side by side).
#ifndef IB_CLEAR_FRAMES
#define IB_CLEAR_FRAMES 15
#endif
static constexpr uint8_t CLEAR_FRAMES = IB_CLEAR_FRAMES;
#ifndef IB_BLACK_FRAMES
#define IB_BLACK_FRAMES 15
#endif
static constexpr uint8_t BLACK_FRAMES = IB_BLACK_FRAMES;
// Extra black drive on the black pixels alone, after the dark gray's pull-back: black reaches
// BLACK_FRAMES + BLACK_EXTRA_FRAMES in all while the dark gray keeps the drive it had at
// BLACK_FRAMES (a longer pass for both made the dark gray land darker, closer to black).
#ifndef IB_BLACK_EXTRA
#define IB_BLACK_EXTRA 5
#endif
static constexpr uint8_t BLACK_EXTRA_FRAMES = IB_BLACK_EXTRA;
// The pass-by-pass render darkened light gray by 1 frame. After the clear of every pixel to white the
// same frame lands lighter (.70 of white against its .48), so 2 frames: .35, a little darker than it was.
#ifndef IB_LIGHT_FRAMES
#define IB_LIGHT_FRAMES 2
#endif
static constexpr uint8_t LIGHT_FRAMES = IB_LIGHT_FRAMES;
#ifndef IB_RET1
#define IB_RET1 2
#endif
static constexpr uint8_t RET1_FRAMES = IB_RET1;  // through uint8_t, so an override above 255 cannot wrap to 0 unseen
static_assert(CLEAR_FRAMES > 0 && BLACK_FRAMES > 0 && BLACK_EXTRA_FRAMES > 0 && RET1_FRAMES > 0 && LIGHT_FRAMES > 0,
              "every pass needs at least one frame: a zero-frame state is undefined on the controller");
// One drive pass of `select` on the pixels with lo <= level <= hi, in rows [row0, row1) of the
// frame (fb, or `saved` streamed from flash).
bool rangePass(const uint8_t* fb, uint8_t select, uint8_t frames, uint8_t lo, uint8_t hi, File* saved = nullptr,
               uint16_t row0 = 0, uint16_t row1 = EPD_H) {
  return loadStepLUTs(select, frames) && uploadRange(fb, lo, hi, saved, row0, row1) && refreshDisplay();
}
// Clear (unshade `shown`, or flash when it is null), then clear every pixel to white, drive the new
// image's dark gray and black pixels to black, pull the dark gray back and darken the light gray. Stops at the first BUSY timeout: never
// reload LUTs or re-trigger 0x12 on a busy panel.
bool refreshBySequence(File* shown) {
  if (!(shown ? unshade(*shown) : flashClear())) {
    Serial.println("[IB] WARN: clear BUSY timeout -> abort refresh");
    return false;
  }
  Serial.printf("[IB] cleared (%s)\n", shown ? "no flash" : "flash");
  const char* failed =
      !rangePass(g_fb, LUT_DRIVE_WHITE, CLEAR_FRAMES, GRAY_WHITE, GRAY_BLACK) ? "clear to white" :
      !rangePass(g_fb, LUT_DRIVE_BLACK, BLACK_FRAMES, GRAY_WHITE + 2, GRAY_BLACK) ? "black" :
      !rangePass(g_fb, LUT_DRIVE_WHITE, RET1_FRAMES, GRAY_WHITE + 2, GRAY_BLACK - 1) ? "dark gray pull-back" :
      !rangePass(g_fb, LUT_DRIVE_BLACK, BLACK_EXTRA_FRAMES, GRAY_BLACK, GRAY_BLACK) ? "extra black" :
      !rangePass(g_fb, LUT_DRIVE_BLACK, LIGHT_FRAMES, GRAY_WHITE + 1, GRAY_WHITE + 1) ? "light gray" : nullptr;
  if (failed) Serial.printf("[IB] WARN: %s pass BUSY timeout\n", failed);
  return !failed;
}
// The saved copy of the frame on the panel, open for streaming, or an invalid File
// if a flash is due (forceFlash, or the panel's content is unknown) or it cannot be
// read. Either way the record leaves SHOWN_FILE first (deleted when it won't be
// used, else moved aside), so a reset or a failed draw leaves no copy that no longer
// matches the panel; the caller closes the File and removes SHOWN_OLD once the draw
// is over.
File openShown(bool forceFlash) {
  if (forceFlash || !g_shownKnown) {
    LittleFS.remove(SHOWN_FILE);
    return File();
  }
  LittleFS.remove(SHOWN_OLD);
  if (!LittleFS.rename(SHOWN_FILE, SHOWN_OLD)) return File();
  File f = LittleFS.open(SHOWN_OLD, "r");
  if (f && f.size() != (size_t)IB_FRAME_LEN) {
    Serial.println("[IB] WARN: saved frame has the wrong size -> flash clear");
    f.close();
    return File();
  }
  return f;
}
// Record what the panel shows, in renderer levels. Turns g_fb from panel canvas
// back into renderer levels in place, whether or not the write succeeds.
bool saveShown() {
  for (uint32_t i = 0; i < IB_FRAME_LEN; i++) g_fb[i] = ~g_fb[i];
  File f = LittleFS.open(SHOWN_FILE, "w");
  if (!f) return false;
  bool ok = f.write(g_fb, IB_FRAME_LEN) == IB_FRAME_LEN;
  f.close();
  return ok;
}
#endif

// Draw whatever is in g_fb (native -> panel canvas via per-byte NOT).
// Mutates g_fb in place: refill it before drawing it again. forceFlash = clear with
// the full flash even though the panel's content is known (a manual refresh).
// Returns false if the refresh stopped on a BUSY timeout (the panel may show a
// partial image).
bool drawFrame(bool forceFlash = false) {
  Serial.printf("[IB] heap: %u free, %u largest block\n", (unsigned)ESP.getFreeHeap(), (unsigned)ESP.getMaxAllocHeap());
  for (uint32_t i = 0; i < IB_FRAME_LEN; i++) g_fb[i] = ~g_fb[i];
  unsigned long t0 = millis();
  initGrayMode();
#if IB_SHADE_REFRESH
  File shown = openShown(forceFlash);
  const bool flashed = !shown;
  if (flashed) Serial.println(forceFlash ? "[IB] manual refresh -> flash clear" : "[IB] panel content unknown -> flash clear");
  bool ok = refreshBySequence(flashed ? nullptr : &shown);
  shown.close();
  LittleFS.remove(SHOWN_OLD);
#else
  (void)forceFlash;  // the single pass always flashes
  bool ok = loadGrayLUTs();  // original order: LUTs, then RAM, then refresh
  if (ok) {
    uploadFrame(g_fb, UPLOAD_LEVELS);
    ok = refreshDisplay();
  } else {
    Serial.println("[IB] WARN: LUT load BUSY timeout -> skip refresh");
  }
#endif
  sleepDisplay();
  const unsigned long ms = millis() - t0;  // the draw alone, without the save below
#if IB_SHADE_REFRESH
  const bool saved = ok && saveShown();
  if (ok && !saved) Serial.println("[IB] WARN: could not save the frame -> next draw flashes");
  g_shownKnown = saved;
#endif
  if (ok) Serial.printf("[IB] drew frame in %lu ms\n", ms);
  else Serial.printf("[IB] WARN: frame draw incomplete after %lu ms\n", ms);
  return ok;
}

#if IB_TEST_BARS
static void fillBars() {  // four vertical bars, native levels 0..3
  const uint32_t bpr = EPD_W / 4;
  for (uint32_t row = 0; row < EPD_H; row++)
    for (uint32_t col = 0; col < bpr; col++) g_fb[row * bpr + col] = (uint8_t)((col * 4 / bpr) * 0x55);
}
#if IB_TEST_BARS == 1
void drawTestBars() {
  fillBars();
  if (drawFrame()) Serial.println("[IB] test bars: white | light gray | dark gray | black");
  else Serial.println("[IB] WARN: test bars draw incomplete");
}
#elif IB_TEST_BARS == 12
// Light gray calibration: the four bars in four strips, the light gray of each darkened by 1, 2, 3
// and 4 frames from white (LIGHT_FRAMES), after the same clear, black, pull-back and extra black as
// in production. g_fb is put back to renderer levels at the end.
void drawTestBars() {
  fillBars();
  for (uint32_t i = 0; i < IB_FRAME_LEN; i++) g_fb[i] = ~g_fb[i];
  initGrayMode();
  bool ok = flashClear() && rangePass(g_fb, LUT_DRIVE_WHITE, CLEAR_FRAMES, GRAY_WHITE, GRAY_BLACK) &&
            rangePass(g_fb, LUT_DRIVE_BLACK, BLACK_FRAMES, GRAY_WHITE + 2, GRAY_BLACK) &&
            rangePass(g_fb, LUT_DRIVE_WHITE, RET1_FRAMES, GRAY_WHITE + 2, GRAY_BLACK - 1) &&
            rangePass(g_fb, LUT_DRIVE_BLACK, BLACK_EXTRA_FRAMES, GRAY_BLACK, GRAY_BLACK);
  const uint16_t strip = EPD_H / 4;
  for (int s = 0; ok && s < 4; s++) {
    ok = rangePass(g_fb, LUT_DRIVE_BLACK, s + 1, GRAY_WHITE + 1, GRAY_WHITE + 1, nullptr, s * strip, (s + 1) * strip);
    Serial.printf("[IB] strip %d: light gray darkened %d frames %s\n", s + 1, s + 1, ok ? "ok" : "BUSY");
  }
  sleepDisplay();
  for (uint32_t i = 0; i < IB_FRAME_LEN; i++) g_fb[i] = ~g_fb[i];
  g_shownKnown = false;
  Serial.println(ok ? "[IB] light gray strips drawn" : "[IB] WARN: light gray strips incomplete");
}
#elif IB_TEST_BARS == 13
static void fillBands() {  // four horizontal bands, native levels 0..3
  const uint32_t bpr = EPD_W / 4;
  for (uint32_t row = 0; row < EPD_H; row++) memset(g_fb + row * bpr, (uint8_t)((row * 4 / EPD_H) * 0x55), bpr);
}
// End to end through drawFrame: the bars, two minutes for a photo, then the bands over them.
void drawTestBars() {
  fillBars();
  bool ok = drawFrame();
  Serial.println("[IB] photograph the bars now; drawing the bands over them in 120 s");
  delay(120000);
  fillBands();
  ok = ok && drawFrame();
  Serial.println(ok ? "[IB] bars and bands drawn" : "[IB] WARN: draw incomplete");
}
#else
#error "IB_TEST_BARS: 1 = four bars, 12 = light gray strips, 13 = bars then bands"
#endif
#endif

void epdBegin() {
  pinMode(EPD_CS_PIN, OUTPUT);  digitalWrite(EPD_CS_PIN, HIGH);
  pinMode(EPD_DC_PIN, OUTPUT);  digitalWrite(EPD_DC_PIN, HIGH);
  pinMode(EPD_RES_PIN, OUTPUT); digitalWrite(EPD_RES_PIN, HIGH);
  pinMode(EPD_BUSY_PIN, INPUT);
  hspi.begin(EPD_SCK_PIN, -1, EPD_MOSI_PIN, -1);
}

// The baked screens are memcpy_P'd as whole frames: catch a regenerated header
// with the wrong geometry at compile time, not as a garbled panel.
static_assert(sizeof(RESET_SCREEN_LANDSCAPE) == IB_FRAME_LEN && sizeof(RESET_SCREEN_PORTRAIT) == IB_FRAME_LEN,
              "reset_screen.h frame size != IB_FRAME_LEN");
static_assert(sizeof(WRONG_CODE_SCREEN_LANDSCAPE) == IB_FRAME_LEN && sizeof(WRONG_CODE_SCREEN_PORTRAIT) == IB_FRAME_LEN,
              "wrong_code_screen.h frame size != IB_FRAME_LEN");

// Draw one baked screen pair from PROGMEM (into g_fb, then drawFrame).
// Returns false if the refresh stopped on a BUSY timeout.
bool drawBakedScreen(const uint8_t* landscape, const uint8_t* portrait, const char* name, uint8_t orientation, bool forceFlash = false) {
  memcpy_P(g_fb, orientation == ORIENT_PORTRAIT ? portrait : landscape, IB_FRAME_LEN);
  const char* orient = orientation == ORIENT_PORTRAIT ? "portrait" : "landscape";
  bool ok = drawFrame(forceFlash);
  if (ok) Serial.printf("[IB] drew %s screen (%s)\n", name, orient);
  else Serial.printf("[IB] WARN: %s screen (%s) draw incomplete\n", name, orient);
  return ok;
}
bool drawResetScreen(uint8_t orientation) {
  return drawBakedScreen(RESET_SCREEN_LANDSCAPE, RESET_SCREEN_PORTRAIT, "reset", orientation);
}
bool drawWrongCodeScreen(uint8_t orientation, bool forceFlash = false) {
  return drawBakedScreen(WRONG_CODE_SCREEN_LANDSCAPE, WRONG_CODE_SCREEN_PORTRAIT, "wrong-code", orientation, forceFlash);
}

// ----- LittleFS cached frame pair (from firmware/orientation) ---------------
bool mountFS() {
  if (LittleFS.begin(true)) return true;
  Serial.println("[IB] LittleFS mount FAILED");
  return false;
}
bool readFrameFromFlash(uint8_t orientation) {
  File f = LittleFS.open(ORIENT_FILE, "r");
  if (!f) { Serial.println("[IB] no cached frames yet"); return false; }
  if (f.size() < (size_t)IB_FRAME_LEN * 2) { f.close(); return false; }
  f.seek((size_t)orientation * IB_FRAME_LEN);
  size_t got = f.read(g_fb, IB_FRAME_LEN);
  f.close();
  return got == IB_FRAME_LEN;
}
// False if there is no cached frame or the draw stopped on a BUSY timeout.
bool drawOrientationFromFlash(uint8_t orientation, bool forceFlash = false) {
  if (!readFrameFromFlash(orientation)) return false;
  return drawFrame(forceFlash);
}

// ----- NVS config -----------------------------------------------------------
void loadConfig() {
  g_prefs.begin(NVS_NAMESPACE, true);
  g_provisioned = g_prefs.getBool("provisioned", false);
  g_ssid = g_prefs.getString("ssid", "");
  g_pass = g_prefs.getString("pass", "");
  g_server = g_prefs.getString("server", "");
  g_deviceid = g_prefs.getString("deviceid", "");
  uint8_t nvsOrient = g_prefs.getUChar("orient", ORIENT_LANDSCAPE);
  g_prefs.end();
  if (g_server.length() == 0) g_server = DEFAULT_SERVER;
  // Cold boot clears RTC — restore orientation from NVS so a battery pull doesn't
  // silently revert to landscape.
  esp_sleep_wakeup_cause_t cause = esp_sleep_get_wakeup_cause();
  if (cause != ESP_SLEEP_WAKEUP_EXT1 && cause != ESP_SLEEP_WAKEUP_TIMER) g_orientation = nvsOrient;
}
void persistOrientation(uint8_t orientation) {
  g_orientation = orientation;
  g_prefs.begin(NVS_NAMESPACE, false);
  g_prefs.putUChar("orient", orientation);
  g_prefs.end();
}
void saveConfig(const String& ssid, const String& pass, const String& serverUrl, const String& deviceid) {
  g_prefs.begin(NVS_NAMESPACE, false);
  g_prefs.putString("ssid", ssid);
  g_prefs.putString("pass", pass);
  g_prefs.putString("server", serverUrl);
  g_prefs.putString("deviceid", deviceid);
  g_prefs.putBool("provisioned", true);
  g_prefs.end();
}
void clearConfig() {
  g_prefs.begin(NVS_NAMESPACE, false);
  g_prefs.clear();  // wipe the whole namespace so the device boots pristine
  g_prefs.end();
  memset(g_lastModified, 0, sizeof(g_lastModified));  // else the same id re-provisioned gets a 304 with no cached frames
  g_wrongCodeShown = false;  // belongs to the old Device ID; never carry it past a reset
  LittleFS.remove(ORIENT_FILE);  // the cached frames belonged to the old device
}
bool haveConfig() { return g_provisioned && g_deviceid.length() && g_ssid.length(); }

// ----- Wi-Fi + /frames pull (from orientation, NVS-driven) ------------------
bool ensureWifi() {
  if (WiFi.status() == WL_CONNECTED) return true;
  Serial.printf("[IB] Wi-Fi connecting to '%s' ...\n", g_ssid.c_str());
  WiFi.mode(WIFI_STA);
  WiFi.disconnect(true);
  delay(100);
  WiFi.begin(g_ssid.c_str(), g_pass.c_str());
  for (int i = 0; i < 40 && WiFi.status() != WL_CONNECTED; i++) { delay(500); Serial.print('.'); }
  Serial.println();
  if (WiFi.status() == WL_CONNECTED) { Serial.print("[IB] Wi-Fi OK, IP "); Serial.println(WiFi.localIP()); return true; }
  Serial.println("[IB] Wi-Fi FAILED");
  return false;
}
bool readExact(WiFiClient* s, uint8_t* buf, int len) {
  int got = 0;
  unsigned long idle = millis();
  const unsigned long start = millis();
  while (got < len && millis() - idle < 15000 && millis() - start < 60000) {
    int avail = s->available();
    if (avail > 0) { int n = (int)s->readBytes(buf + got, (size_t)min(avail, len - got)); got += n; idle = millis(); }
    else delay(1);
  }
  return got == len;
}
void adoptRefreshInterval(HTTPClient& http) {
  String ri = http.header("X-Refresh-Interval");
  if (!ri.length()) return;
  long secs = ri.toInt();
  if (secs <= 0) return;
  if (secs < 15) secs = 15;
  if (secs > 86400) secs = 86400;
  g_sleepSeconds = (uint32_t)secs;
  Serial.printf("[IB] refresh interval -> %lu s\n", (unsigned long)secs);
}
bool streamHalfToFile(WiFiClient* s, File& f) {
  if (!readExact(s, g_fb, IB_FRAME_LEN)) return false;
  return f.write(g_fb, IB_FRAME_LEN) == (size_t)IB_FRAME_LEN;
}
// Whether an https server URL points at our own production host, whose CA we pin.
// A self-hosted server may use any CA (including a self-signed one), so it stays
// unverified.
bool isProductionServer(const String& serverUrl) {
  int start = serverUrl.indexOf("//");
  if (start < 0) return true;  // no "//" (e.g. a bare "https"): fail closed (pin)
  String host = serverUrl.substring(start + 2);
  int end = host.indexOf('/');
  if (end >= 0) host = host.substring(0, end);
  host = host.substring(host.lastIndexOf('@') + 1);  // drop any user:password@
  end = host.indexOf(':');
  if (end >= 0) host = host.substring(0, end);
  if (host.endsWith(".")) host.remove(host.length() - 1);
  host.toLowerCase();
  return host == "www.infobento.com" || host == "infobento.com";
}
// unconditional (a manual refresh): send no If-Modified-Since, so the server cannot
// answer 304, and clear the panel with the full flash. The stored validator is left
// alone, and is replaced only by a successful 200.
void pullFrames(bool unconditional = false) {
  if (!ensureWifi()) return;
  bool tls = g_server.startsWith("https");
  String url = g_server + "/api/device/" + g_deviceid + "/frames";
  WiFiClientSecure secureClient;
  WiFiClient plainClient;
  WiFiClient* client;
  if (tls) {
    bool pin = isProductionServer(g_server);
    if (!pin) Serial.println("[IB] TLS: self-hosted server, certificate NOT verified");
    ibConfigureTls(secureClient, pin);
    client = &secureClient;
  } else client = &plainClient;

  HTTPClient http;
  ibConfigureTimeouts(http);
  http.begin(*client, url);
  const char* collect[] = { "Last-Modified", "ETag", "X-Refresh-Interval", "X-Frame-Landscape-Bytes", "X-Frame-Portrait-Bytes" };
  http.collectHeaders(collect, 5);
  http.addHeader("X-Panel", IB_PANEL);
  // Both validators: a server that issues ETags compares If-None-Match (which
  // also encodes the panel size); an older one falls back to If-Modified-Since.
  if (!unconditional && g_lastModified[0]) http.addHeader("If-Modified-Since", g_lastModified);
  if (!unconditional && g_etag[0]) http.addHeader("If-None-Match", g_etag);
  Serial.printf("[IB] X-Panel: %s\n", IB_PANEL);
  int code = http.GET();
  Serial.printf("[IB] GET /frames -> %d\n", code);
  if (code < 0 && tls) ibLogTlsError(secureClient);
  adoptRefreshInterval(http);

  if (code == 304) { Serial.println("[IB] 304 -> keep cached frames"); http.end(); return; }
  if (code == 422) {
    // A 422 is one of two server verdicts, told apart by the error name in its body.
    // pair_code_not_device_id (#281): this device was set up with the sticker's pair
    // code instead of its Device ID, so no pull will ever succeed. Say so on the panel
    // instead of silently keeping the setup screen. Drawn once, then left on the panel
    // across deep-sleep wakes (g_wrongCodeShown); a 5 s hold redraws it, since that
    // asked for visible feedback. It carries X-Refresh-Interval (a day), adopted above,
    // so retries back off. Anything else (unsupported_panel, #288) keeps the last frame.
    String errBody = http.getString();
    http.end();
    if (errBody.indexOf("\"pair_code_not_device_id\"") >= 0) {
      Serial.println("[IB] 422 -> Device ID is a pair code -> wrong-code screen");
      // Marked shown only once fully drawn, so a BUSY-aborted draw retries next wake.
      if (!g_wrongCodeShown || unconditional) g_wrongCodeShown = drawWrongCodeScreen(g_orientation, unconditional);
    } else {
      Serial.printf("[IB] ERROR server does not support panel %s (422) -> keep last frame\n", IB_PANEL);
    }
    return;
  }
  if (code != 200) { Serial.printf("[IB] status %d -> keep last frame\n", code); http.end(); return; }

  long landBytes = http.header("X-Frame-Landscape-Bytes").toInt();
  long portBytes = http.header("X-Frame-Portrait-Bytes").toInt();
  if (landBytes != (long)IB_FRAME_LEN || portBytes != (long)IB_FRAME_LEN) {
    Serial.printf("[IB] WARN bad frame sizes L=%ld P=%ld (want %d) -> skip\n", landBytes, portBytes, (int)IB_FRAME_LEN);
    http.end(); return;
  }
  WiFiClient* stream = http.getStreamPtr();
  if (stream == nullptr) { Serial.println("[IB] ERROR: null stream"); http.end(); return; }

  bool ok = false;
  {
    File f = LittleFS.open(ORIENT_TMP, "w");
    if (!f) Serial.println("[IB] ERROR: open tmp");
    else { ok = streamHalfToFile(stream, f) && streamHalfToFile(stream, f); f.close(); }
  }
  http.end();
  if (!ok) { Serial.println("[IB] ERROR: short read -> keep prior cache"); LittleFS.remove(ORIENT_TMP); return; }
  LittleFS.remove(ORIENT_FILE);
  if (!LittleFS.rename(ORIENT_TMP, ORIENT_FILE)) { Serial.println("[IB] ERROR: rename failed"); LittleFS.remove(ORIENT_TMP); return; }

  String lm = http.header("Last-Modified");
  if (lm.length()) { strncpy(g_lastModified, lm.c_str(), sizeof(g_lastModified) - 1); g_lastModified[sizeof(g_lastModified) - 1] = '\0'; }
  // Replace (or clear) the ETag on every 200, so a validator from an older server
  // response can never outlive the frames it described.
  String et = http.header("ETag");
  strncpy(g_etag, et.c_str(), sizeof(g_etag) - 1); g_etag[sizeof(g_etag) - 1] = '\0';
  Serial.printf("[IB] stored both frames, Last-Modified: %s, ETag: %s\n", g_lastModified, g_etag[0] ? g_etag : "(none)");
  g_wrongCodeShown = false;
  if (!drawOrientationFromFlash(g_orientation, unconditional)) Serial.println("[IB] WARN: draw-after-store failed");
}

// ----- Captive portal (streamlined from firmware/provisioning) --------------
String apSsid() {
  uint8_t mac[6];
  WiFi.macAddress(mac);
  char ssid[16];
  snprintf(ssid, sizeof(ssid), "InfoBento-%02X%02X", mac[4], mac[5]);
  return String(ssid);
}
String htmlEscape(const String& s) {
  String o;
  for (size_t i = 0; i < s.length(); i++) {
    char c = s[i];
    if (c == '&') o += "&amp;"; else if (c == '<') o += "&lt;"; else if (c == '>') o += "&gt;";
    else if (c == '"') o += "&quot;"; else o += c;
  }
  return o;
}
String setupPage(const String& err) {
  String h = "<!doctype html><html><head><meta charset='utf-8'>"
             "<meta name='viewport' content='width=device-width,initial-scale=1'>"
             "<title>Set up InfoBento</title><style>"
             "body{background:#fff;color:#000;font-family:ui-monospace,Menlo,Consolas,monospace;max-width:24rem;margin:2rem auto;padding:0 1rem}"
             "h1{font-size:1.2rem;border-bottom:1px solid #000;padding-bottom:.5rem}"
             "label{display:block;margin:1rem 0 .25rem;font-size:.85rem}"
             "input{width:100%;padding:.6rem;font:inherit;background:#fff;border:1px solid #000;box-sizing:border-box}"
             "button{width:100%;margin-top:1.5rem;padding:.6rem;font:inherit;cursor:pointer;font-weight:bold;border:1px solid #000;background:#fff}"
             "button:hover{background:#000;color:#fff}.err{color:#a00;margin-top:1rem}</style></head><body>"
             "<h1>Set up InfoBento</h1>";
  if (err.length()) h += "<div class='err'>" + htmlEscape(err) + "</div>";
  h += "<form method='POST' action='/save'>"
       "<label>Wi-Fi network</label><input name='ssid' placeholder='Your Wi-Fi name'>"
       "<label>Wi-Fi password</label><input name='pass' type='password' placeholder='(blank if open)'>"
       "<label>Device ID (36 characters, not the pair code on the sticker)</label>"
       "<input name='deviceid' placeholder='xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx' autocomplete='off' autocapitalize='off' autocorrect='off' spellcheck='false'>"
       "<label>Server (optional)</label><input name='server' placeholder='https://www.infobento.com'>"
       "<button type='submit'>Connect</button></form></body></html>";
  return h;
}
// A Device ID is a server-minted UUID: 36 chars, 8-4-4-4-12 hex. Anything else
// (notably the sticker's six-character pair code, #281) can never pull frames,
// so reject it here rather than let the device 404 forever.
bool isUuidShaped(const String& s) {
  if (s.length() != 36) return false;
  for (unsigned i = 0; i < 36; i++) {
    char c = s[i];
    if (i == 8u || i == 13u || i == 18u || i == 23u) { if (c != '-') return false; }
    else if (!isxdigit((unsigned char)c)) return false;
  }
  return true;
}
static const char* DEVICE_ID_HELP =
    "That is not a Device ID. The Device ID is 36 characters, like "
    "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx. The 6-character code on the sticker is the "
    "pair code: it is only for claiming the device at www.infobento.com. The Device ID "
    "comes with your device; during early testing, from whoever registered it.";
void redirectToPortal() {
  server.sendHeader("Location", String("http://") + AP_IP.toString() + "/");
  server.send(302, "text/plain", "");
}
void handleRoot() { server.send(200, "text/html", setupPage("")); }
bool tryJoin(const String& ssid, const String& pass) {
  Serial.printf("[IB] joining '%s' ...\n", ssid.c_str());
  WiFi.begin(ssid.c_str(), pass.c_str());
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < JOIN_TIMEOUT_MS) { dns.processNextRequest(); delay(50); }
  if (WiFi.status() == WL_CONNECTED) { Serial.print("[IB] joined, IP "); Serial.println(WiFi.localIP()); return true; }
  Serial.println("[IB] join FAILED");
  WiFi.disconnect(false);
  return false;
}
void handleSave() {
  String ssid = server.arg("ssid"); ssid.trim();
  String pass = server.arg("pass");
  String deviceid = server.arg("deviceid"); deviceid.trim();
  String serverUrl = server.arg("server"); serverUrl.trim();
  if (!ssid.length()) { server.send(200, "text/html", setupPage("Enter your Wi-Fi network name.")); return; }
  if (ssid.length() > 32) { server.send(200, "text/html", setupPage("Network name is too long (max 32).")); return; }
  if (pass.length() && (pass.length() < 8 || pass.length() > 63)) { server.send(200, "text/html", setupPage("Password must be 8-63 characters.")); return; }
  if (!deviceid.length()) { server.send(200, "text/html", setupPage("Enter the Device ID.")); return; }
  if (!isUuidShaped(deviceid)) {
    // Log only the length: the value may be a live pair code or a mistyped secret.
    Serial.printf("[IB] portal: Device ID rejected (not UUID-shaped, %u chars)\n", (unsigned)deviceid.length());
    server.send(200, "text/html", setupPage(DEVICE_ID_HELP)); return;
  }
  deviceid.toLowerCase();  // the server mints lowercase UUIDs and matches the id exactly
  if (serverUrl.length() && !serverUrl.startsWith("http://") && !serverUrl.startsWith("https://")) {
    server.send(200, "text/html", setupPage("Server URL must start with http:// or https://.")); return;
  }
  if (tryJoin(ssid, pass)) {
    saveConfig(ssid, pass, serverUrl, deviceid);
    Serial.println("[IB] provisioned -> config saved, rebooting into dashboard");
    server.send(200, "text/html", "<!doctype html><meta charset=utf-8><h1>Connected</h1><p>Your InfoBento is setting up its display now.</p>");
    delay(1500);
    ESP.restart();
  } else {
    server.send(200, "text/html", setupPage("Could not join that network. Check the password and try again."));
  }
}
void startAP() {
  String ssid = apSsid();
  Serial.printf("[IB] no config -> AP mode, SSID '%s' (open)\n", ssid.c_str());
  WiFi.mode(WIFI_AP_STA);
  WiFi.softAPConfig(AP_IP, AP_IP, AP_MASK);
  WiFi.softAP(ssid.c_str());
  delay(100);
  dns.start(DNS_PORT, "*", AP_IP);
  server.on("/", HTTP_GET, handleRoot);
  server.on("/save", HTTP_POST, handleSave);
  server.on("/hotspot-detect.html", HTTP_GET, redirectToPortal);
  server.on("/generate_204", HTTP_GET, redirectToPortal);
  server.on("/gen_204", HTTP_GET, redirectToPortal);
  server.on("/ncsi.txt", HTTP_GET, redirectToPortal);
  server.on("/connecttest.txt", HTTP_GET, redirectToPortal);
  server.onNotFound(redirectToPortal);
  server.begin();
  g_apMode = true;
  Serial.println("[IB] captive portal up");
}

// ----- Reset + orientation flip ---------------------------------------------
void factoryReset() {
  Serial.println("[IB] WHITE x2 5s -> factory reset (draw screen, wipe config)");
  drawResetScreen(g_orientation);
  clearConfig();
  delay(200);
  ESP.restart();
}
// Both white buttons held 5s (awake AP-mode polling path).
void checkResetCombo() {
  bool both = (digitalRead(WHITE_BTN_R_GPIO) == LOW) && (digitalRead(WHITE_BTN_L_GPIO) == LOW);
  if (both) {
    if (!g_comboDown) { g_comboDown = true; g_comboStart = millis(); Serial.println("[IB] both white down — hold 5s to reset"); }
    else if (millis() - g_comboStart >= RESET_HOLD_MS) factoryReset();
  } else {
    if (g_comboDown) Serial.println("[IB] white combo released");
    g_comboDown = false;
  }
}
// Green flips the reset screen (AP-mode polling path).
void checkGreenButton() {
  bool pressed = (digitalRead(GREEN_BTN_GPIO) == LOW);
  if (pressed && !g_greenDown) {
    delay(20);
    if (digitalRead(GREEN_BTN_GPIO) == LOW) {
      g_orientation = (g_orientation == ORIENT_LANDSCAPE) ? ORIENT_PORTRAIT : ORIENT_LANDSCAPE;
      drawResetScreen(g_orientation);
    }
  }
  g_greenDown = pressed;
}
// Flip the cached DASHBOARD orientation (deep-sleep green-wake path).
void handleOrientationFlip() {
  uint8_t next = (g_orientation == ORIENT_LANDSCAPE) ? ORIENT_PORTRAIT : ORIENT_LANDSCAPE;
  Serial.printf("[IB] green -> flip to %s\n", next == ORIENT_PORTRAIT ? "portrait" : "landscape");
  // The panel shows the wrong-code screen, not cached frames: flip that instead.
  if (g_wrongCodeShown) {
    if (drawWrongCodeScreen(next)) persistOrientation(next);
    else g_wrongCodeShown = false;  // partial screen: the next pull redraws it in the saved orientation
    return;
  }
  if (drawOrientationFromFlash(next)) persistOrientation(next);
  else Serial.println("[IB] flip not drawn (no cached frame or BUSY timeout) -> orientation unchanged");
}
// Green held REFRESH_HOLD_MS (deep-sleep green-wake path): pull the latest config
// now rather than at the next timer wake (#280). The GET is unconditional, so the
// server cannot answer 304 and the redraw doubles as the confirmation that the
// hold registered. The redraw clears with the full flash, which also removes
// ghosting. A failed pull leaves the stored validator intact.
void handleForcedRefresh() {
  Serial.println("[IB] green held 5s -> pull latest config");
  pullFrames(/*unconditional=*/true);
  // Give the user time to let go; goToSleep() skips arming any pin still held.
  unsigned long t0 = millis();
  while (digitalRead(GREEN_BTN_GPIO) == LOW && millis() - t0 < REFRESH_RELEASE_WAIT_MS) delay(20);
}
// Deep-sleep button wake: a reset combo (both white, 5s), a green hold (5s, pull
// now) or a green tap (orientation flip, acted on at release).
void handleWakeButtons() {
  pinMode(GREEN_BTN_GPIO, INPUT_PULLUP);
  pinMode(WHITE_BTN_R_GPIO, INPUT_PULLUP);
  pinMode(WHITE_BTN_L_GPIO, INPUT_PULLUP);
  delay(30);
  if (digitalRead(WHITE_BTN_R_GPIO) == LOW && digitalRead(WHITE_BTN_L_GPIO) == LOW) {
    Serial.println("[IB] both white down on wake — hold 5s to reset");
    unsigned long t0 = millis();
    bool releasedEarly = false;
    while (millis() - t0 < RESET_HOLD_MS) {
      if (digitalRead(WHITE_BTN_R_GPIO) != LOW || digitalRead(WHITE_BTN_L_GPIO) != LOW) {
        Serial.println("[IB] combo released early -> no reset");
        releasedEarly = true;
        break;
      }
      delay(20);
    }
    if (!releasedEarly) factoryReset();  // does not return
    // Released early: fall through, so a green pressed at the same time still counts.
  }
  // A tap can be released before boot reaches this point, so the ext1 wake
  // status — not the live pin level — decides whether green was the trigger.
  // A green that happens to be down during a white-right wake is not a gesture.
  bool greenWoke = (esp_sleep_get_ext1_wakeup_status() & (1ULL << GREEN_BTN_GPIO)) != 0;
  if (!greenWoke) {
    Serial.println("[IB] button wake, no actionable button -> no-op");
    return;
  }
  // The press is what woke us, so millis() since boot is the hold time so far;
  // timing from here instead would demand ~300 ms of boot overhead on top.
  while (digitalRead(GREEN_BTN_GPIO) == LOW) {
    if (millis() >= REFRESH_HOLD_MS) { handleForcedRefresh(); return; }
    delay(20);
  }
  handleOrientationFlip();
}

void goToSleep() {
  WiFi.disconnect(true);
  WiFi.mode(WIFI_OFF);
  // Arm ext1 on green (orientation flip / 5s pull) AND white-right (reset combo
  // entry). Keep both pull-ups powered so they idle HIGH and a press pulls LOW
  // (ANY_LOW wake). A pin that is LOW right now (held past the release window, or
  // stuck) is left out: ANY_LOW would wake straight back up and loop on it until
  // the battery dies. The timer wake still runs, and re-arms it once released.
  rtc_gpio_pullup_en((gpio_num_t)GREEN_BTN_GPIO);   rtc_gpio_pulldown_dis((gpio_num_t)GREEN_BTN_GPIO);
  rtc_gpio_pullup_en((gpio_num_t)WHITE_BTN_R_GPIO); rtc_gpio_pulldown_dis((gpio_num_t)WHITE_BTN_R_GPIO);
  uint64_t wakeMask = 0;
  if (digitalRead(GREEN_BTN_GPIO) == HIGH) wakeMask |= (1ULL << GREEN_BTN_GPIO);
  else Serial.println("[IB] green still down -> not armed for wake this sleep");
  if (digitalRead(WHITE_BTN_R_GPIO) == HIGH) wakeMask |= (1ULL << WHITE_BTN_R_GPIO);
  else Serial.println("[IB] white-right still down -> not armed for wake this sleep");
  if (wakeMask) esp_sleep_enable_ext1_wakeup(wakeMask, ESP_EXT1_WAKEUP_ANY_LOW);
  uint32_t secs = g_sleepSeconds ? g_sleepSeconds : (uint32_t)IB_SLEEP_SECONDS;
  // A disarmed button would otherwise stay dead until the next scheduled wake
  // (8 h by default). Wake sooner to re-arm it once it has been released.
  const uint64_t fullMask = (1ULL << GREEN_BTN_GPIO) | (1ULL << WHITE_BTN_R_GPIO);
  if (wakeMask != fullMask) secs = min(secs, (uint32_t)REARM_SLEEP_MAX_SECONDS);
  esp_sleep_enable_timer_wakeup((uint64_t)secs * 1000000ULL);
  Serial.printf("[IB] deep sleep %us (or button)\n", (unsigned)secs);
  Serial.flush();
  esp_deep_sleep_start();
}

void setup() {
  Serial.begin(115200);
  delay(200);
  g_bootCount++;
  esp_sleep_wakeup_cause_t cause = esp_sleep_get_wakeup_cause();
  bool buttonWake = (cause == ESP_SLEEP_WAKEUP_EXT1);
  bool timerWake = (cause == ESP_SLEEP_WAKEUP_TIMER);
  Serial.printf("[IB E1001] integrated — boot #%u, cause %d %s\n", (unsigned)g_bootCount, (int)cause,
                buttonWake ? "(button)" : timerWake ? "(RTC timer)" : "(cold boot)");

  epdBegin();
  pinMode(GREEN_BTN_GPIO, INPUT_PULLUP);
  pinMode(WHITE_BTN_R_GPIO, INPUT_PULLUP);
  pinMode(WHITE_BTN_L_GPIO, INPUT_PULLUP);

  g_fb = (uint8_t*)malloc(IB_FRAME_LEN);
  if (!g_fb) { Serial.println(F("[IB] FATAL: alloc 96KB failed")); goToSleep(); return; }
  const bool mounted = mountFS();
#if IB_TEST_BARS
  drawTestBars();  // needs no filesystem: it only records the frame if there is one
  free(g_fb); g_fb = nullptr;
  goToSleep();
  return;
#endif
  if (!mounted) { free(g_fb); g_fb = nullptr; goToSleep(); return; }
  loadConfig();

  if (haveConfig()) {
    if (buttonWake) handleWakeButtons();  // reset combo, orientation flip, or 5s-hold pull
    else pullFrames();                    // cold/timer: fetch both, store, draw current
    free(g_fb); g_fb = nullptr;
    goToSleep();
    return;
  }

  // Not configured -> show setup instructions on the panel and run the portal.
  // Keep g_fb allocated: the AP loop redraws the reset screen on green flips.
  Serial.println("[IB] not configured -> provisioning");
  drawResetScreen(g_orientation);
  startAP();
}

void loop() {
  // Reached only in AP/provisioning mode; the configured path ends in deep sleep.
  if (g_apMode) {
    dns.processNextRequest();
    server.handleClient();
  }
  checkResetCombo();
  checkGreenButton();
  delay(5);
}
