#include "qmi8658.h"

#include "board_pins.h"
#include "esp_check.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "i2c_bus.h"

static const char *TAG = "qmi8658";

#define REG_WHOAMI   0x00
#define WHOAMI_VAL   0x05
#define REG_CTRL1    0x02
#define REG_CTRL2    0x03
#define REG_CTRL3    0x04
#define REG_CTRL5    0x06
#define REG_CTRL7    0x08
#define REG_RESET    0x60
#define RESET_VAL    0xB0
#define REG_AX_L     0x35

/* CTRL1: ADDR_AI (bit6) + INT2_EN (bit4); BE=0 → little-endian → 0x50
 * CTRL2: aFS=011 (±16g) | aODR=0110 → 0x36 (112 Hz 6-DoF until live profile)
 * CTRL3: gFS=111 (±2048 dps) | gODR=0110 → 0x76
 * CTRL5: gLPF_EN=1, gLPF_MODE=11 (13.37% ODR ≈ 7.5 Hz @ 56 Hz) -> bits[6:4]=0x70
 *        aLPF_EN=1, aLPF_MODE=10 (5.39% ODR ≈ 3.0 Hz @ 56 Hz)  -> bits[2:0]=0x05
 * 6-DoF ODR codes: 0x7=56, 0x6=112, 0x5=224, 0x4=448.4 Hz (not accel-only 500).
 * Wide ranges avoid clipping during fast arm strokes. */
#define CTRL1_VAL    0x50
#define CTRL2_VAL    0x36
#define CTRL3_VAL    0x76
#define CTRL5_VAL    0x75
/* CTRL7: DRDY_DIS=0 routes data-ready pulses to INT2; gEN=1, aEN=1. */
#define CTRL7_VAL    0x03
#define ACCEL_FS_CODE 3
#define GYRO_FS_CODE  7

static i2c_master_dev_handle_t s_dev;
static qmi8658_scale_t s_scale = {
    .accel_lsb_per_g = 2048,
    .gyro_lsb_per_dps = 16,
    .accel_fs_code = ACCEL_FS_CODE,
    .gyro_fs_code = GYRO_FS_CODE,
};
static bool s_ready;

static esp_err_t read_id_stable(void)
{
    int match = 0;
    for (int i = 0; i < 5; i++) {
        uint8_t id = 0;
        esp_err_t err = i2c_bus_read_reg(s_dev, REG_WHOAMI, &id);
        ESP_LOGI(TAG, "WHO_AM_I[%d]=0x%02X (%s)", i, id, esp_err_to_name(err));
        if (err != ESP_OK) {
            match = 0;
            vTaskDelay(pdMS_TO_TICKS(20));
            continue;
        }
        match = (id == WHOAMI_VAL) ? match + 1 : 0;
        if (match >= 3) {
            return ESP_OK;
        }
        vTaskDelay(pdMS_TO_TICKS(20));
    }
    return ESP_ERR_INVALID_RESPONSE;
}

esp_err_t qmi8658_init(void)
{
    ESP_RETURN_ON_ERROR(i2c_bus_probe(BOARD_QMI8658_ADDR), TAG, "probe");
    ESP_RETURN_ON_ERROR(i2c_bus_add_device(BOARD_QMI8658_ADDR, &s_dev), TAG, "add");
    ESP_RETURN_ON_ERROR(read_id_stable(), TAG, "id");
    ESP_RETURN_ON_ERROR(i2c_bus_write_reg(s_dev, REG_RESET, RESET_VAL), TAG, "rst");
    vTaskDelay(pdMS_TO_TICKS(50));
    /* Without ADDR_AI, a 12-byte read from 0x35 does not walk AX..GZ → garbage "noise". */
    ESP_RETURN_ON_ERROR(i2c_bus_write_reg(s_dev, REG_CTRL1, CTRL1_VAL), TAG, "CTRL1");
    ESP_RETURN_ON_ERROR(i2c_bus_write_reg(s_dev, REG_CTRL2, CTRL2_VAL), TAG, "CTRL2");
    ESP_RETURN_ON_ERROR(i2c_bus_write_reg(s_dev, REG_CTRL3, CTRL3_VAL), TAG, "CTRL3");
    ESP_RETURN_ON_ERROR(i2c_bus_write_reg(s_dev, REG_CTRL5, CTRL5_VAL), TAG, "CTRL5");
    ESP_RETURN_ON_ERROR(i2c_bus_write_reg(s_dev, REG_CTRL7, CTRL7_VAL), TAG, "CTRL7");

    uint8_t c1 = 0, c2 = 0, c3 = 0, c5 = 0;
    ESP_RETURN_ON_ERROR(i2c_bus_read_reg(s_dev, REG_CTRL1, &c1), TAG, "rd CTRL1");
    ESP_RETURN_ON_ERROR(i2c_bus_read_reg(s_dev, REG_CTRL2, &c2), TAG, "rd CTRL2");
    ESP_RETURN_ON_ERROR(i2c_bus_read_reg(s_dev, REG_CTRL3, &c3), TAG, "rd CTRL3");
    ESP_RETURN_ON_ERROR(i2c_bus_read_reg(s_dev, REG_CTRL5, &c5), TAG, "rd CTRL5");
    ESP_LOGI(TAG, "CTRL1=0x%02X CTRL2=0x%02X CTRL3=0x%02X CTRL5=0x%02X scale a=%u LSB/g g=%u LSB/dps",
             c1, c2, c3, c5, s_scale.accel_lsb_per_g, s_scale.gyro_lsb_per_dps);
    s_ready = true;
    return ESP_OK;
}

esp_err_t qmi8658_read_raw(qmi8658_raw_t *out)
{
    ESP_RETURN_ON_FALSE(s_ready && out, ESP_ERR_INVALID_STATE, TAG, "bad state");
    uint8_t buf[12];
    ESP_RETURN_ON_ERROR(i2c_bus_read_regs(s_dev, REG_AX_L, buf, sizeof(buf)), TAG, "read");
    out->ax = (int16_t)((buf[1] << 8) | buf[0]);
    out->ay = (int16_t)((buf[3] << 8) | buf[2]);
    out->az = (int16_t)((buf[5] << 8) | buf[4]);
    out->gx = (int16_t)((buf[7] << 8) | buf[6]);
    out->gy = (int16_t)((buf[9] << 8) | buf[8]);
    out->gz = (int16_t)((buf[11] << 8) | buf[10]);
    return ESP_OK;
}

esp_err_t qmi8658_set_odr_for_rate(uint16_t rate_hz)
{
    ESP_RETURN_ON_FALSE(s_ready, ESP_ERR_INVALID_STATE, TAG, "not ready");
    /* Use sensor-native rates so seq / rate is an exact, uniform timebase. */
    uint8_t odr;
    if (rate_hz == 56) {
        odr = 0x07;
    } else if (rate_hz == 112) {
        odr = 0x06;
    } else if (rate_hz == 224) {
        odr = 0x05;
    } else if (rate_hz == 448) {
        odr = 0x04; /* 6-DoF 448.4 Hz; accel-only column lists 500 Hz */
    } else {
        return ESP_ERR_INVALID_ARG;
    }
    uint8_t ctrl2 = (uint8_t)((ACCEL_FS_CODE << 4) | odr);
    uint8_t ctrl3 = (uint8_t)((GYRO_FS_CODE << 4) | odr);
    ESP_RETURN_ON_ERROR(i2c_bus_write_reg(s_dev, REG_CTRL2, ctrl2), TAG, "CTRL2");
    ESP_RETURN_ON_ERROR(i2c_bus_write_reg(s_dev, REG_CTRL3, ctrl3), TAG, "CTRL3");
    ESP_LOGI(TAG, "trajectory profile %u Hz CTRL2=0x%02X CTRL3=0x%02X",
             (unsigned)rate_hz, ctrl2, ctrl3);
    return ESP_OK;
}

esp_err_t qmi8658_power_down(void)
{
    ESP_RETURN_ON_FALSE(s_ready, ESP_ERR_INVALID_STATE, TAG, "not ready");
    /* Datasheet CTRL7 then CTRL1: sensors off, then SensorDisable (bit0)
     * gates the internal oscillator. Power-down current is a few microamps;
     * leaving 6-DoF mode running would dominate deep-sleep current. */
    ESP_RETURN_ON_ERROR(i2c_bus_write_reg(s_dev, REG_CTRL7, 0x00), TAG, "CTRL7 off");
    ESP_RETURN_ON_ERROR(i2c_bus_write_reg(s_dev, REG_CTRL1, (uint8_t)(CTRL1_VAL | 0x01)),
                        TAG, "CTRL1 disable");
    s_ready = false;
    ESP_LOGI(TAG, "power-down: CTRL7=0, CTRL1 SensorDisable (oscillator off)");
    return ESP_OK;
}

esp_err_t qmi8658_get_scale(qmi8658_scale_t *out)
{
    ESP_RETURN_ON_FALSE(s_ready && out, ESP_ERR_INVALID_STATE, TAG, "bad state");
    *out = s_scale;
    return ESP_OK;
}
