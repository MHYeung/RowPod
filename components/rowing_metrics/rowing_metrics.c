#include "rowing_metrics.h"

#include <math.h>
#include <string.h>

#ifndef ROWPOD_HOST
#include "esp_log.h"
static const char *TAG = "rowing_metrics";
#endif

#define REFRACTORY_MS        350.0
#define OMEGA_PEAK_MIN       25.0f
#define GRAVITY_TRIM_TAU_S   2.0f
#define BIAS_CLAMP_DPS       40.0f
#define STILL_GYRO_MAX_DPS   50.0f
#define DC_ALPHA             0.2f
#define DC_TAU_S             0.45f
#define NOMINAL_CENTRE_DEG   -12.0f
#define MIN_ARC_DEG          20.0f
#define FINISH_TIMEOUT_MS    2500.0
#define FEATHER_TRACK_R      0.7f
#define FEATHER_TRACK_RANGE  0.45f
#define FEATHER_TRUST_DRIVES 2

enum {
    ANGLE_REF_NONE = 0,
    ANGLE_REF_AUTO = 1,
    ANGLE_REF_ZERO = 2,
};

typedef struct {
    bool valid;
    double t;
    float theta;
    float feather;
} rm_ev_t;

static rowing_stroke_cb_t s_cb;

static double s_prev_t;
static bool s_have_prev;
static float s_theta;
static float s_omega;
static bool s_zeroed;
static uint8_t s_angle_ref;
static float s_raw;
static float s_dc;
static float s_dc_target;
static float s_mid_ref;
static bool s_have_mid;
static uint16_t s_dc_strokes;
static float s_g[3];
static bool s_g_init;
static uint8_t s_shaft_axis;
static float s_shaft_vec[3];
static float s_shaft_pos[3];
static float s_shaft_neg[3];
static int s_shaft_pos_n;
static int s_shaft_neg_n;
static bool s_shaft_confident;
static float s_feather_ref;
static float s_feather;
static float s_feather_sin;
static float s_feather_cos;
static int s_feather_n;
static bool s_expect_finish;
static float s_last_omega;
static double s_last_t;
static float s_last_theta;
static float s_last_feather;
static double s_t_omega;
static bool s_have_t_omega;
static float s_peak_abs;
static bool s_have_event;
static double s_last_event_t;
static rm_ev_t s_catch;
static rm_ev_t s_finish;
static bool s_feather_trusted;
static uint8_t s_drive_leak;
static uint8_t s_drive_done;
static int8_t s_sign;
static uint16_t s_stroke_idx;
static uint32_t s_catch_index;
static uint32_t s_live_index;
static double s_prev_catch_t;
static bool s_have_prev_catch;

static float s_omega_bias;
static float s_gyro_bias[3];
static float s_still_sec;
static float s_still_sum_x;
static float s_still_sum_y;
static float s_still_sum_z;
static int s_still_n;
static bool s_parked;
static bool s_has_prev_gyro;
static float s_prev_gx;
static float s_prev_gy;
static float s_prev_gz;
static float s_recent_arcs[5];
static int s_recent_arcs_n;
static double s_prev_locked_catch_t;
static bool s_have_prev_locked_catch;
static float s_last_catch_raw;
static bool s_have_last_catch_raw;
static float s_prev_locked_catch_raw;
static double s_prev_locked_finish_t;
static float s_prev_locked_finish_raw;
static float s_auto_centred_arc;
static int s_auto_strokes;

static int s_drive_n;
static float s_sum_th, s_sum_fe, s_sum_thth, s_sum_fefe, s_sum_thfe;
static float s_min_th, s_max_th, s_min_fe, s_max_fe;

static float wrap180(float deg)
{
    return deg - 360.0f * roundf(deg / 360.0f);
}

static float clampf(float v, float lo, float hi)
{
    if (v < lo) {
        return lo;
    }
    if (v > hi) {
        return hi;
    }
    return v;
}

static float hypot3(float x, float y, float z)
{
    float h = sqrtf(x * x + y * y + z * z);
    return (h > 1e-9f) ? h : 1e-9f;
}

static int pick_shaft(const float g[3])
{
    float mag0 = fabsf(g[0]);
    float mag1 = fabsf(g[1]);
    float mag2 = fabsf(g[2]);
    int axis = 0;
    if (mag1 < mag0) {
        axis = 1;
    }
    float best = (axis == 0) ? mag0 : mag1;
    if (mag2 < best) {
        axis = 2;
    }
    return axis;
}

static float feather_deg(const float g[3], int axis)
{
    int j = (axis + 1) % 3;
    int k = (axis + 2) % 3;
    return atan2f(g[j], g[k]) * (180.0f / 3.14159265f);
}

static void initial_shaft_vector(const float g[3], int seed_axis, float out[3])
{
    float gn = hypot3(g[0], g[1], g[2]);
    float gx = g[0] / gn;
    float gy = g[1] / gn;
    float gz = g[2] / gn;
    float ex = (seed_axis == 0) ? 1.0f : 0.0f;
    float ey = (seed_axis == 1) ? 1.0f : 0.0f;
    float ez = (seed_axis == 2) ? 1.0f : 0.0f;
    float d = ex * gx + ey * gy + ez * gz;
    float sx = ex - d * gx;
    float sy = ey - d * gy;
    float sz = ez - d * gz;
    float sn = sqrtf(sx * sx + sy * sy + sz * sz);
    if (sn < 1e-6f) {
        out[0] = ex;
        out[1] = ey;
        out[2] = ez;
        return;
    }
    out[0] = sx / sn;
    out[1] = sy / sn;
    out[2] = sz / sn;
}

static float feather_deg_from_shaft(const float g[3], const float shaft[3], int seed_axis)
{
    float sn = hypot3(shaft[0], shaft[1], shaft[2]);
    float sx = shaft[0] / sn;
    float sy = shaft[1] / sn;
    float sz = shaft[2] / sn;
    int k = (seed_axis + 2) % 3;
    float kx = (k == 0) ? 1.0f : 0.0f;
    float ky = (k == 1) ? 1.0f : 0.0f;
    float kz = (k == 2) ? 1.0f : 0.0f;
    float dk = kx * sx + ky * sy + kz * sz;
    float ukx = kx - dk * sx;
    float uky = ky - dk * sy;
    float ukz = kz - dk * sz;
    float ukn = sqrtf(ukx * ukx + uky * uky + ukz * ukz);
    if (ukn < 1e-6f) {
        int alt = (seed_axis + 1) % 3;
        kx = (alt == 0) ? 1.0f : 0.0f;
        ky = (alt == 1) ? 1.0f : 0.0f;
        kz = (alt == 2) ? 1.0f : 0.0f;
        dk = kx * sx + ky * sy + kz * sz;
        ukx = kx - dk * sx;
        uky = ky - dk * sy;
        ukz = kz - dk * sz;
        ukn = sqrtf(ukx * ukx + uky * uky + ukz * ukz);
        if (ukn < 1e-6f) {
            return feather_deg(g, seed_axis);
        }
    }
    ukx /= ukn;
    uky /= ukn;
    ukz /= ukn;
    float ujx = uky * sz - ukz * sy;
    float ujy = ukz * sx - ukx * sz;
    float ujz = ukx * sy - uky * sx;
    float gj = g[0] * ujx + g[1] * ujy + g[2] * ujz;
    float gk = g[0] * ukx + g[1] * uky + g[2] * ukz;
    return atan2f(gj, gk) * (180.0f / 3.14159265f);
}

static void reset_drive(void)
{
    s_drive_n = 0;
    s_sum_th = s_sum_fe = s_sum_thth = s_sum_fefe = s_sum_thfe = 0.0f;
    s_min_th = 1e30f;
    s_max_th = -1e30f;
    s_min_fe = 1e30f;
    s_max_fe = -1e30f;
}

static void reset_all(void)
{
    memset(&s_catch, 0, sizeof(s_catch));
    memset(&s_finish, 0, sizeof(s_finish));
    s_prev_t = 0.0;
    s_have_prev = false;
    s_theta = 0.0f;
    s_omega = 0.0f;
    s_zeroed = false;
    s_angle_ref = ANGLE_REF_NONE;
    s_raw = 0.0f;
    s_dc = 0.0f;
    s_dc_target = 0.0f;
    s_mid_ref = 0.0f;
    s_have_mid = false;
    s_dc_strokes = 0;
    s_g[0] = 0.0f;
    s_g[1] = 0.0f;
    s_g[2] = 1.0f;
    s_g_init = false;
    s_shaft_axis = 2;
    s_shaft_vec[0] = 0.0f;
    s_shaft_vec[1] = 0.0f;
    s_shaft_vec[2] = 1.0f;
    s_shaft_pos[0] = 0.0f;
    s_shaft_pos[1] = 0.0f;
    s_shaft_pos[2] = 1.0f;
    s_shaft_neg[0] = 0.0f;
    s_shaft_neg[1] = 0.0f;
    s_shaft_neg[2] = 1.0f;
    s_shaft_pos_n = 0;
    s_shaft_neg_n = 0;
    s_shaft_confident = false;
    s_feather_ref = 0.0f;
    s_feather = 0.0f;
    s_feather_sin = 0.0f;
    s_feather_cos = 0.0f;
    s_feather_n = 0;
    s_expect_finish = false;
    s_last_omega = 0.0f;
    s_last_t = 0.0;
    s_last_theta = 0.0f;
    s_last_feather = 0.0f;
    s_t_omega = 0.0;
    s_have_t_omega = false;
    s_peak_abs = 0.0f;
    s_have_event = false;
    s_last_event_t = -1e30;
    s_feather_trusted = true;
    s_drive_leak = 0;
    s_drive_done = 0;
    s_sign = 1;
    s_stroke_idx = 0;
    s_catch_index = 0;
    s_live_index = 0;
    s_prev_catch_t = 0.0;
    s_have_prev_catch = false;
    s_omega_bias = 0.0f;
    s_gyro_bias[0] = 0.0f;
    s_gyro_bias[1] = 0.0f;
    s_gyro_bias[2] = 0.0f;
    s_still_sec = 0.0f;
    s_still_sum_x = 0.0f;
    s_still_sum_y = 0.0f;
    s_still_sum_z = 0.0f;
    s_still_n = 0;
    s_parked = false;
    s_has_prev_gyro = false;
    s_prev_gx = 0.0f;
    s_prev_gy = 0.0f;
    s_prev_gz = 0.0f;
    s_recent_arcs_n = 0;
    s_prev_locked_catch_t = 0.0;
    s_have_prev_locked_catch = false;
    s_last_catch_raw = 0.0f;
    s_have_last_catch_raw = false;
    s_prev_locked_catch_raw = 0.0f;
    s_prev_locked_finish_t = 0.0;
    s_prev_locked_finish_raw = 0.0f;
    s_auto_centred_arc = 0.0f;
    s_auto_strokes = 0;
    reset_drive();
}

void rowing_metrics_init(void)
{
    reset_all();
}

void rowing_metrics_set_stroke_cb(rowing_stroke_cb_t cb)
{
    s_cb = cb;
}

void rowing_metrics_set_sign(int sign)
{
    s_sign = (sign < 0) ? -1 : 1;
}

void rowing_metrics_zero(void)
{
    s_dc = s_raw;
    s_dc_target = s_raw;
    s_have_mid = false;
    s_dc_strokes = 0;
    s_shaft_axis = (uint8_t)pick_shaft(s_g);
    initial_shaft_vector(s_g, s_shaft_axis, s_shaft_vec);
    memcpy(s_shaft_pos, s_shaft_vec, sizeof(s_shaft_pos));
    memcpy(s_shaft_neg, s_shaft_vec, sizeof(s_shaft_neg));
    s_shaft_pos_n = 0;
    s_shaft_neg_n = 0;
    s_shaft_confident = false;
    s_feather_ref = feather_deg_from_shaft(s_g, s_shaft_vec, s_shaft_axis);
    s_feather = 0.0f;
    s_feather_sin = 0.0f;
    s_feather_cos = 0.0f;
    s_feather_n = 0;
    s_expect_finish = false;
    s_zeroed = true;
    s_angle_ref = ANGLE_REF_ZERO;
    s_theta = 0.0f;
    s_recent_arcs_n = 0;
    s_have_prev_locked_catch = false;
    s_have_last_catch_raw = false;
    s_auto_centred_arc = 0.0f;
    s_auto_strokes = 0;
    s_feather_trusted = true;
    s_drive_leak = 0;
    s_drive_done = 0;
    reset_drive();
}

void rowing_metrics_clear(void)
{
    memset(&s_catch, 0, sizeof(s_catch));
    memset(&s_finish, 0, sizeof(s_finish));
    s_expect_finish = false;
    s_peak_abs = 0.0f;
    s_have_event = false;
    s_last_event_t = -1e30;
    s_have_prev_catch = false;
}

void rowing_metrics_get_calib(rowing_calib_t *out)
{
    if (!out) {
        return;
    }
    out->sign = s_sign;
    out->zeroed = s_zeroed;
    out->shaft_axis = s_shaft_axis;
    float ddeg = clampf(s_feather_ref * 10.0f, -32768.0f, 32767.0f);
    out->feather_ddeg = (int16_t)lroundf(ddeg);
}

void rowing_metrics_get_live(rowing_live_t *out)
{
    if (!out) {
        return;
    }
    out->sample_index = s_live_index;
    out->theta_deg = s_theta;
    out->feather_deg = s_feather;
    out->omega_dps = s_omega;
    out->zeroed = s_zeroed;
    out->ref_valid = s_angle_ref != ANGLE_REF_NONE;
    out->in_drive = s_expect_finish;
    out->feather_trusted = s_feather_trusted;
}

void rowing_metrics_restore(const rowing_calib_t *in)
{
    if (!in) {
        return;
    }
    s_sign = (in->sign < 0) ? -1 : 1;
    s_shaft_axis = (in->shaft_axis > 2) ? 2 : in->shaft_axis;
    s_feather_ref = (float)in->feather_ddeg / 10.0f;
    s_shaft_vec[0] = (s_shaft_axis == 0) ? 1.0f : 0.0f;
    s_shaft_vec[1] = (s_shaft_axis == 1) ? 1.0f : 0.0f;
    s_shaft_vec[2] = (s_shaft_axis == 2) ? 1.0f : 0.0f;
    memcpy(s_shaft_pos, s_shaft_vec, sizeof(s_shaft_pos));
    memcpy(s_shaft_neg, s_shaft_vec, sizeof(s_shaft_neg));
    s_shaft_pos_n = 0;
    s_shaft_neg_n = 0;
    s_shaft_confident = false;
    /* Horizontal oar angle cannot survive deep sleep without a heading sensor;
     * restore axis/feather seed and leave angle_ref auto-centring. */
    s_zeroed = false;
    s_angle_ref = ANGLE_REF_NONE;
    s_dc = 0.0f;
    s_dc_target = 0.0f;
    s_raw = 0.0f;
    s_theta = 0.0f;
}

static float clamp_bias(float v)
{
    return clampf(v, -BIAS_CLAMP_DPS, BIAS_CLAMP_DPS);
}

static void update_gravity(float ax_g, float ay_g, float az_g,
                           float gx_dps, float gy_dps, float gz_dps,
                           float dt, bool dt_ok)
{
    float an = hypot3(ax_g, ay_g, az_g);
    if (!s_g_init && an > 0.5f && an < 1.8f) {
        s_g[0] = ax_g / an;
        s_g[1] = ay_g / an;
        s_g[2] = az_g / an;
        s_g_init = true;
    }
    float gx_cal = gx_dps - s_gyro_bias[0];
    float gy_cal = gy_dps - s_gyro_bias[1];
    float gz_cal = gz_dps - s_gyro_bias[2];
    if (!dt_ok) {
        s_prev_gx = gx_cal;
        s_prev_gy = gy_cal;
        s_prev_gz = gz_cal;
        s_has_prev_gyro = true;
        return;
    }
    const float deg2rad = 3.14159265f / 180.0f;
    float wx = 0.5f * ((s_has_prev_gyro ? s_prev_gx : gx_cal) + gx_cal) * deg2rad;
    float wy = 0.5f * ((s_has_prev_gyro ? s_prev_gy : gy_cal) + gy_cal) * deg2rad;
    float wz = 0.5f * ((s_has_prev_gyro ? s_prev_gz : gz_cal) + gz_cal) * deg2rad;
    float alpha_dps2 = s_has_prev_gyro
        ? hypot3(gx_cal - s_prev_gx, gy_cal - s_prev_gy, gz_cal - s_prev_gz) / dt
        : 0.0f;
    s_prev_gx = gx_cal;
    s_prev_gy = gy_cal;
    s_prev_gz = gz_cal;
    s_has_prev_gyro = true;

    float c1x = wy * s_g[2] - wz * s_g[1];
    float c1y = wz * s_g[0] - wx * s_g[2];
    float c1z = wx * s_g[1] - wy * s_g[0];
    float c2x = wy * c1z - wz * c1y;
    float c2y = wz * c1x - wx * c1z;
    float c2z = wx * c1y - wy * c1x;
    float half_dt2 = 0.5f * dt * dt;
    s_g[0] = s_g[0] - c1x * dt + c2x * half_dt2;
    s_g[1] = s_g[1] - c1y * dt + c2y * half_dt2;
    s_g[2] = s_g[2] - c1z * dt + c2z * half_dt2;

    float mu_norm = clampf(1.0f - fabsf(an - 1.0f) / 0.15f, 0.0f, 1.0f);
    float alpha_ratio = alpha_dps2 / 1200.0f;
    float mu_alpha = 1.0f / (1.0f + alpha_ratio * alpha_ratio);
    float mu_a = mu_norm * mu_alpha;
    if (mu_a > 0.0f) {
        float tau = s_parked ? 0.5f : GRAVITY_TRIM_TAU_S;
        float k = mu_a * (1.0f - expf(-dt / tau));
        s_g[0] += k * (ax_g / an - s_g[0]);
        s_g[1] += k * (ay_g / an - s_g[1]);
        s_g[2] += k * (az_g / an - s_g[2]);
    }
    float gn = hypot3(s_g[0], s_g[1], s_g[2]);
    s_g[0] /= gn;
    s_g[1] /= gn;
    s_g[2] /= gn;
}

static float raw_gravity_rate(float gx_dps, float gy_dps, float gz_dps)
{
    float gn = hypot3(s_g[0], s_g[1], s_g[2]);
    float gx_w = gx_dps - s_gyro_bias[0];
    float gy_w = gy_dps - s_gyro_bias[1];
    float gz_w = gz_dps - s_gyro_bias[2];
    return (float)s_sign *
           (gx_w * s_g[0] + gy_w * s_g[1] + gz_w * s_g[2]) / gn;
}

static float vertical_rate(float gx_dps, float gy_dps, float gz_dps)
{
    float gn = hypot3(s_g[0], s_g[1], s_g[2]);
    float gxb = s_g[0] / gn;
    float gyb = s_g[1] / gn;
    float gzb = s_g[2] / gn;
    float gx_w = gx_dps - s_gyro_bias[0];
    float gy_w = gy_dps - s_gyro_bias[1];
    float gz_w = gz_dps - s_gyro_bias[2];
    float w_dot_g = gx_w * gxb + gy_w * gyb + gz_w * gzb;
    if (s_shaft_confident) {
        float c = gxb * s_shaft_vec[0] + gyb * s_shaft_vec[1] + gzb * s_shaft_vec[2];
        if (fabsf(c) < 0.35f) {
            float w_dot_s = gx_w * s_shaft_vec[0] +
                            gy_w * s_shaft_vec[1] +
                            gz_w * s_shaft_vec[2];
            float denom = 1.0f - c * c;
            return (float)s_sign * (w_dot_g - c * w_dot_s) / denom;
        }
    }
    return (float)s_sign * w_dot_g;
}

static void update_shaft_from_recovery(float gx_dps, float gy_dps, float gz_dps,
                                       float raw_omega_vert)
{
    float gx_w = gx_dps - s_gyro_bias[0];
    float gy_w = gy_dps - s_gyro_bias[1];
    float gz_w = gz_dps - s_gyro_bias[2];
    float w_norm = hypot3(gx_w, gy_w, gz_w);
    float gn = hypot3(s_g[0], s_g[1], s_g[2]);
    float gx = s_g[0] / gn;
    float gy = s_g[1] / gn;
    float gz = s_g[2] / gn;
    bool updated = false;
    float old_raw = feather_deg_from_shaft(s_g, s_shaft_vec, s_shaft_axis);

    if (w_norm > 95.0f && fabsf(raw_omega_vert) < 0.55f * w_norm) {
        float ux = gx_w / w_norm;
        float uy = gy_w / w_norm;
        float uz = gz_w / w_norm;
        float raw_dot = ux * s_shaft_vec[0] + uy * s_shaft_vec[1] + uz * s_shaft_vec[2];
        if (fabsf(raw_dot) > 0.65f) {
            const float alpha = 0.20f;
            if (raw_dot > 0.0f) {
                if (s_shaft_pos_n == 0) {
                    s_shaft_pos[0] = ux;
                    s_shaft_pos[1] = uy;
                    s_shaft_pos[2] = uz;
                } else {
                    float bx = s_shaft_pos[0] + alpha * (ux - s_shaft_pos[0]);
                    float by = s_shaft_pos[1] + alpha * (uy - s_shaft_pos[1]);
                    float bz = s_shaft_pos[2] + alpha * (uz - s_shaft_pos[2]);
                    float bn = hypot3(bx, by, bz);
                    s_shaft_pos[0] = bx / bn;
                    s_shaft_pos[1] = by / bn;
                    s_shaft_pos[2] = bz / bn;
                }
                s_shaft_pos_n++;
            } else {
                float nx = -ux;
                float ny = -uy;
                float nz = -uz;
                if (s_shaft_neg_n == 0) {
                    s_shaft_neg[0] = nx;
                    s_shaft_neg[1] = ny;
                    s_shaft_neg[2] = nz;
                } else {
                    float bx = s_shaft_neg[0] + alpha * (nx - s_shaft_neg[0]);
                    float by = s_shaft_neg[1] + alpha * (ny - s_shaft_neg[1]);
                    float bz = s_shaft_neg[2] + alpha * (nz - s_shaft_neg[2]);
                    float bn = hypot3(bx, by, bz);
                    s_shaft_neg[0] = bx / bn;
                    s_shaft_neg[1] = by / bn;
                    s_shaft_neg[2] = bz / bn;
                }
                s_shaft_neg_n++;
            }
            if (s_shaft_pos_n >= 5 && s_shaft_neg_n >= 5) {
                float pos_dot_neg = s_shaft_pos[0] * s_shaft_neg[0] +
                                    s_shaft_pos[1] * s_shaft_neg[1] +
                                    s_shaft_pos[2] * s_shaft_neg[2];
                float sx = s_shaft_pos[0] + s_shaft_neg[0];
                float sy = s_shaft_pos[1] + s_shaft_neg[1];
                float sz = s_shaft_pos[2] + s_shaft_neg[2];
                float sn = hypot3(sx, sy, sz);
                float cand_x = sx / sn;
                float cand_y = sy / sn;
                float cand_z = sz / sn;
                float s_dot_g = cand_x * gx + cand_y * gy + cand_z * gz;
                if (pos_dot_neg > 0.60f && fabsf(s_dot_g) < 0.35f) {
                    s_shaft_vec[0] = cand_x;
                    s_shaft_vec[1] = cand_y;
                    s_shaft_vec[2] = cand_z;
                    s_shaft_confident = true;
                    updated = true;
                }
            }
        }
    }

    if (!updated && !s_shaft_confident) {
        float w_dot_g = gx_w * gx + gy_w * gy + gz_w * gz;
        float wpx = gx_w - w_dot_g * gx;
        float wpy = gy_w - w_dot_g * gy;
        float wpz = gz_w - w_dot_g * gz;
        float wp_norm = sqrtf(wpx * wpx + wpy * wpy + wpz * wpz);
        if (wp_norm <= 95.0f || fabsf(raw_omega_vert) >= 0.45f * wp_norm) {
            return;
        }
        float dx = wpx / wp_norm;
        float dy = wpy / wp_norm;
        float dz = wpz / wp_norm;
        float dot = dx * s_shaft_vec[0] + dy * s_shaft_vec[1] + dz * s_shaft_vec[2];
        if (dot < 0.0f) {
            dx = -dx;
            dy = -dy;
            dz = -dz;
            dot = -dot;
        }
        if (dot <= 0.75f) {
            return;
        }
        float bx = s_shaft_vec[0] + 0.08f * (dx - s_shaft_vec[0]);
        float by = s_shaft_vec[1] + 0.08f * (dy - s_shaft_vec[1]);
        float bz = s_shaft_vec[2] + 0.08f * (dz - s_shaft_vec[2]);
        float bn = hypot3(bx, by, bz);
        s_shaft_vec[0] = bx / bn;
        s_shaft_vec[1] = by / bn;
        s_shaft_vec[2] = bz / bn;
        updated = true;
    }

    if (updated && s_angle_ref != ANGLE_REF_NONE) {
        float new_raw = feather_deg_from_shaft(s_g, s_shaft_vec, s_shaft_axis);
        s_feather_ref = wrap180(s_feather_ref + wrap180(new_raw - old_raw));
    }
}

static void note_still_bias(float ax_g, float ay_g, float az_g,
                            float gx_dps, float gy_dps, float gz_dps,
                            float dt, bool dt_ok)
{
    if (!dt_ok) {
        return;
    }
    float an = hypot3(ax_g, ay_g, az_g);
    bool accel_still = fabsf(an - 1.0f) < 0.12f;
    float mx = (s_still_n > 0) ? (s_still_sum_x / (float)s_still_n) : gx_dps;
    float my = (s_still_n > 0) ? (s_still_sum_y / (float)s_still_n) : gy_dps;
    float mz = (s_still_n > 0) ? (s_still_sum_z / (float)s_still_n) : gz_dps;
    bool steady = fabsf(gx_dps) < STILL_GYRO_MAX_DPS &&
                  fabsf(gy_dps) < STILL_GYRO_MAX_DPS &&
                  fabsf(gz_dps) < STILL_GYRO_MAX_DPS &&
                  (s_still_n == 0 ||
                   (fabsf(gx_dps - mx) < 6.0f &&
                    fabsf(gy_dps - my) < 6.0f &&
                    fabsf(gz_dps - mz) < 6.0f));
    if (accel_still && steady) {
        s_still_sec += dt;
        s_still_sum_x += gx_dps;
        s_still_sum_y += gy_dps;
        s_still_sum_z += gz_dps;
        s_still_n++;
        if (s_still_sec >= 0.5f && s_still_n > 0) {
            s_gyro_bias[0] = clamp_bias(s_still_sum_x / (float)s_still_n);
            s_gyro_bias[1] = clamp_bias(s_still_sum_y / (float)s_still_n);
            s_gyro_bias[2] = clamp_bias(s_still_sum_z / (float)s_still_n);
            s_omega_bias = 0.0f;
            s_parked = true;
        }
    } else {
        s_still_sec = 0.0f;
        s_still_sum_x = 0.0f;
        s_still_sum_y = 0.0f;
        s_still_sum_z = 0.0f;
        s_still_n = 0;
        s_parked = false;
    }
}

static float shaft_step(float dt, float omega)
{
    const float nominal = 1.0f / 56.0f;
    const float max_hold = 0.40f;
    if (dt <= 1e-4f || dt >= max_hold) {
        return 0.0f;
    }
    float avg_omega = s_have_prev ? 0.5f * (s_last_omega + omega) : omega;
    if (dt <= nominal * 1.5f) {
        return avg_omega * dt;
    }
    return s_last_omega * (dt - nominal) + avg_omega * nominal;
}

static void accum_drive(float theta, float feather)
{
    s_drive_n++;
    s_sum_th += theta;
    s_sum_fe += feather;
    s_sum_thth += theta * theta;
    s_sum_fefe += feather * feather;
    s_sum_thfe += theta * feather;
    if (theta < s_min_th) {
        s_min_th = theta;
    }
    if (theta > s_max_th) {
        s_max_th = theta;
    }
    if (feather < s_min_fe) {
        s_min_fe = feather;
    }
    if (feather > s_max_fe) {
        s_max_fe = feather;
    }
}

static void accum_raw_feather(float deg)
{
    float rad = deg * (3.14159265f / 180.0f);
    s_feather_sin += sinf(rad);
    s_feather_cos += cosf(rad);
    s_feather_n++;
}

static void score_leak(void)
{
    float r = 0.0f;
    if (s_drive_n >= 8) {
        float n = (float)s_drive_n;
        float num = n * s_sum_thfe - s_sum_th * s_sum_fe;
        float den_x = n * s_sum_thth - s_sum_th * s_sum_th;
        float den_y = n * s_sum_fefe - s_sum_fe * s_sum_fe;
        float den = sqrtf(den_x * den_y);
        if (den > 1e-9f) {
            r = num / den;
        }
    }
    bool leaked = false;
    if (s_drive_n > 0) {
        float th_range = s_max_th - s_min_th;
        float fe_range = s_max_fe - s_min_fe;
        leaked = (fabsf(r) > FEATHER_TRACK_R) ||
                 (th_range > 15.0f && fe_range > FEATHER_TRACK_RANGE * th_range);
    }
    s_drive_done++;
    if (leaked) {
        s_drive_leak++;
    }
    if (s_drive_done >= FEATHER_TRUST_DRIVES) {
        s_feather_trusted = s_drive_leak < FEATHER_TRUST_DRIVES;
    }
    reset_drive();
}

static void remember_arc(float arc)
{
    if (!(arc > 0.0f)) {
        return;
    }
    if (s_recent_arcs_n < 5) {
        s_recent_arcs[s_recent_arcs_n++] = arc;
    } else {
        for (int i = 1; i < 5; i++) {
            s_recent_arcs[i - 1] = s_recent_arcs[i];
        }
        s_recent_arcs[4] = arc;
    }
}

static float arc_floor(void)
{
    if (s_recent_arcs_n <= 0) {
        return MIN_ARC_DEG;
    }
    float tmp[5];
    for (int i = 0; i < s_recent_arcs_n; i++) {
        tmp[i] = s_recent_arcs[i];
    }
    for (int i = 1; i < s_recent_arcs_n; i++) {
        float key = tmp[i];
        int j = i - 1;
        while (j >= 0 && tmp[j] > key) {
            tmp[j + 1] = tmp[j];
            j--;
        }
        tmp[j + 1] = key;
    }
    float mid = tmp[(s_recent_arcs_n - 1) / 2];
    float half = 0.5f * mid;
    return (half > MIN_ARC_DEG) ? half : MIN_ARC_DEG;
}

static float absorb_cycle_drift(double catch_t, float catch_raw,
                                double finish_t, float finish_raw)
{
    float agreed_raw = 0.0f;
    if (s_have_prev_locked_catch) {
        double period_c = (catch_t - s_prev_locked_catch_t) / 1000.0;
        double period_f = (finish_t - s_prev_locked_finish_t) / 1000.0;
        if (period_c > 0.4 && period_c < 8.0 && period_f > 0.4 && period_f < 8.0) {
            float d_catch = catch_raw - s_prev_locked_catch_raw;
            float d_finish = finish_raw - s_prev_locked_finish_raw;
            if (d_catch * d_finish > 0.0f) {
                agreed_raw = (d_catch > 0.0f ? 1.0f : -1.0f) *
                             fminf(fabsf(d_catch), fabsf(d_finish));
            }
            float d_bc = d_catch / (float)period_c;
            float d_bf = d_finish / (float)period_f;
            if (d_bc * d_bf > 0.0f) {
                float agreed = (d_bc > 0.0f ? 1.0f : -1.0f) *
                               fminf(fabsf(d_bc), fabsf(d_bf));
                float step = clampf(agreed, -2.5f, 2.5f);
                s_omega_bias = clamp_bias(s_omega_bias + 0.55f * step);
            }
        }
    }
    s_prev_locked_catch_t = catch_t;
    s_prev_locked_catch_raw = catch_raw;
    s_prev_locked_finish_t = finish_t;
    s_prev_locked_finish_raw = finish_raw;
    s_have_prev_locked_catch = true;
    return agreed_raw;
}

static void auto_centre(rm_ev_t *finish, float finish_raw)
{
    if (!s_catch.valid) {
        return;
    }
    float mid = 0.5f * (s_catch.theta + finish->theta);
    float shift = mid - NOMINAL_CENTRE_DEG;
    s_dc += shift;
    s_dc_target += shift;
    s_theta -= shift;
    s_catch.theta -= shift;
    finish->theta -= shift;
    if (s_feather_n > 0) {
        s_feather_ref = atan2f(s_feather_sin, s_feather_cos) * (180.0f / 3.14159265f);
    }
    s_catch.feather = wrap180(s_catch.feather - s_feather_ref);
    finish->feather = wrap180(finish->feather - s_feather_ref);
    s_feather = wrap180(feather_deg_from_shaft(s_g, s_shaft_vec, s_shaft_axis) - s_feather_ref);
    s_mid_ref = NOMINAL_CENTRE_DEG;
    s_have_mid = true;
    s_angle_ref = ANGLE_REF_AUTO;
    s_prev_locked_catch_t = s_catch.t;
    s_prev_locked_catch_raw = s_have_last_catch_raw ? s_last_catch_raw : finish_raw;
    s_prev_locked_finish_t = finish->t;
    s_prev_locked_finish_raw = finish_raw;
    s_have_prev_locked_catch = true;
    float arc = fabsf(finish->theta - s_catch.theta);
    s_auto_centred_arc = arc;
    s_auto_strokes = 1;
    remember_arc(arc);
}

static void lock_dc(rm_ev_t *finish, float finish_raw)
{
    if (!s_catch.valid) {
        return;
    }
    if (s_angle_ref == ANGLE_REF_NONE) {
        auto_centre(finish, finish_raw);
        return;
    }
    float mid = 0.5f * (s_catch.theta + finish->theta);
    float arc = fabsf(finish->theta - s_catch.theta);
    if (s_angle_ref == ANGLE_REF_AUTO &&
        s_auto_strokes < 5 &&
        s_auto_centred_arc < 65.0f &&
        arc > 1.25f * s_auto_centred_arc) {
        float shift = mid - NOMINAL_CENTRE_DEG;
        s_dc += shift;
        s_dc_target += shift;
        s_theta -= shift;
        s_catch.theta -= shift;
        finish->theta -= shift;
        s_mid_ref = NOMINAL_CENTRE_DEG;
        s_have_mid = true;
        s_auto_centred_arc = arc;
        s_auto_strokes++;
        s_prev_locked_catch_t = s_catch.t;
        s_prev_locked_catch_raw = s_have_last_catch_raw ? s_last_catch_raw : finish_raw;
        s_prev_locked_finish_t = finish->t;
        s_prev_locked_finish_raw = finish_raw;
        s_have_prev_locked_catch = true;
        remember_arc(arc);
        return;
    }
    if (!s_have_mid) {
        s_mid_ref = mid;
        s_have_mid = true;
        s_prev_locked_catch_t = s_catch.t;
        s_prev_locked_catch_raw = s_have_last_catch_raw ? s_last_catch_raw : finish_raw;
        s_prev_locked_finish_t = finish->t;
        s_prev_locked_finish_raw = finish_raw;
        s_have_prev_locked_catch = true;
        remember_arc(arc);
        return;
    }
    float agreed_raw = absorb_cycle_drift(
        s_catch.t,
        s_have_last_catch_raw ? s_last_catch_raw : finish_raw,
        finish->t,
        finish_raw);
    if (s_angle_ref == ANGLE_REF_ZERO) {
        if (agreed_raw != 0.0f) {
            s_dc_target += clampf(agreed_raw, -8.0f, 8.0f);
        }
        s_mid_ref = mid;
        s_dc_strokes++;
        remember_arc(arc);
        return;
    }
    float err = mid - s_mid_ref;
    s_dc_target += DC_ALPHA * err;
    s_dc_strokes++;
    s_auto_strokes++;
    remember_arc(arc);
}

static double interp_cross(double t0, float y0, double t1, float y1)
{
    float denom = y1 - y0;
    double frac = (fabsf(denom) > 1e-12f) ? ((double)(-y0) / (double)denom) : 0.0;
    if (frac < 0.0) {
        frac = 0.0;
    } else if (frac > 1.0) {
        frac = 1.0;
    }
    return t0 + frac * (t1 - t0);
}

static bool maybe_event(double t, double t_omega, float omega, float prev_raw, rm_ev_t *out)
{
    if (fabsf(omega) > s_peak_abs) {
        s_peak_abs = fabsf(omega);
    }
    if (!s_have_t_omega) {
        return false;
    }
    bool crossed_up = (s_last_omega < 0.0f && omega >= 0.0f);
    bool crossed_down = (s_last_omega > 0.0f && omega <= 0.0f);
    if (!crossed_up && !crossed_down) {
        return false;
    }
    if (s_have_event && (t - s_last_event_t) < REFRACTORY_MS) {
        return false;
    }
    if (s_peak_abs < OMEGA_PEAK_MIN) {
        return false;
    }

    bool is_catch = crossed_up;
    if (s_expect_finish && is_catch && s_have_event &&
        (t - s_last_event_t) > FINISH_TIMEOUT_MS) {
        s_expect_finish = false;
        s_recent_arcs_n = 0;
    }
    if (is_catch == s_expect_finish) {
        return false;
    }

    double t_cross = interp_cross(s_t_omega, s_last_omega, t_omega, omega);
    double dt_sample = t - s_last_t;
    double frac = (fabs(dt_sample) > 1e-9) ? ((t_cross - s_last_t) / dt_sample) : 0.0;
    float u = (float)frac;
    if (u < 0.0f) {
        u = 0.0f;
    } else if (u > 1.0f) {
        u = 1.0f;
    }
    float theta_cross = (dt_sample > 1e-9 && dt_sample <= 50.0)
        ? s_last_theta + 0.5f * s_last_omega * u * ((float)dt_sample / 1000.0f)
        : s_last_theta + u * (s_theta - s_last_theta);
    float feather_cross = s_last_feather + u * (s_feather - s_last_feather);
    float raw_cross = prev_raw + u * (s_raw - prev_raw);
    if (is_catch && s_have_mid && !(theta_cross < s_mid_ref)) {
        return false;
    }
    if (!is_catch && s_catch.valid &&
        fabsf(theta_cross - s_catch.theta) < arc_floor()) {
        return false;
    }

    rm_ev_t ev = {
        .valid = true,
        .t = t_cross,
        .theta = theta_cross,
        .feather = feather_cross,
    };
    if (is_catch) {
        if (s_angle_ref == ANGLE_REF_NONE) {
            s_shaft_axis = (uint8_t)pick_shaft(s_g);
            initial_shaft_vector(s_g, s_shaft_axis, s_shaft_vec);
            memcpy(s_shaft_pos, s_shaft_vec, sizeof(s_shaft_pos));
            memcpy(s_shaft_neg, s_shaft_vec, sizeof(s_shaft_neg));
            s_shaft_pos_n = 0;
            s_shaft_neg_n = 0;
            s_shaft_confident = false;
            s_feather_sin = 0.0f;
            s_feather_cos = 0.0f;
            s_feather_n = 0;
        }
        if (s_catch.valid) {
            s_prev_catch_t = s_catch.t;
            s_have_prev_catch = true;
        }
        s_last_catch_raw = raw_cross;
        s_have_last_catch_raw = true;
        s_catch = ev;
        reset_drive();
    } else {
        s_finish = ev;
        lock_dc(&s_finish, raw_cross);
        score_leak();
        ev = s_finish;
    }
    s_expect_finish = is_catch;
    s_peak_abs = 0.0f;
    s_last_event_t = t_cross;
    s_have_event = true;
    *out = ev;
    return true;
}

bool rowing_metrics_push_ms(uint32_t sample_index, float ax_g, float ay_g, float az_g,
                            float gx_dps, float gy_dps, float gz_dps, double t_ms,
                            rowing_stroke_t *out)
{
    s_live_index = sample_index;
    double dt_d = s_have_prev ? (t_ms - s_prev_t) / 1000.0 : 0.0;
    bool dt_ok = (dt_d > 1e-4 && dt_d < 0.05);
    float dt = (float)dt_d;
    float prev_raw = s_raw;

    note_still_bias(ax_g, ay_g, az_g, gx_dps, gy_dps, gz_dps, dt, dt_ok);
    update_gravity(ax_g, ay_g, az_g, gx_dps, gy_dps, gz_dps, dt, dt_ok);

    float omega_raw = vertical_rate(gx_dps, gy_dps, gz_dps);
    float omega = omega_raw - s_omega_bias;
    if (!s_parked && dt_d > 1e-4 && dt_d < 0.40) {
        s_raw += shaft_step(dt, omega);
    }

    if (dt_ok && s_angle_ref != ANGLE_REF_NONE && s_finish.valid && !s_expect_finish) {
        update_shaft_from_recovery(gx_dps, gy_dps, gz_dps,
                                   raw_gravity_rate(gx_dps, gy_dps, gz_dps));
    }

    if (dt_ok && omega > 0.0f) {
        float a = 1.0f - expf(-dt / DC_TAU_S);
        s_dc += a * (s_dc_target - s_dc);
    }
    s_theta = s_raw - s_dc;
    s_feather = wrap180(feather_deg_from_shaft(s_g, s_shaft_vec, s_shaft_axis) - s_feather_ref);
    s_omega = omega;
    if (dt_ok && s_expect_finish) {
        accum_drive(s_theta, s_feather);
        if (s_angle_ref == ANGLE_REF_NONE) {
            accum_raw_feather(feather_deg_from_shaft(s_g, s_shaft_vec, s_shaft_axis));
        }
    }

    double t_omega = t_ms;
    rm_ev_t ev;
    bool got = maybe_event(t_ms, t_omega, omega, prev_raw, &ev);
    /* After a catch, expect_finish is true. After a finish it is false. */
    bool was_catch = got && s_expect_finish;
    bool was_finish = got && !s_expect_finish;
    if (was_catch) {
        s_catch_index = sample_index;
    }

    s_last_omega = omega;
    s_last_t = t_ms;
    s_t_omega = t_omega;
    s_have_t_omega = true;
    s_last_theta = s_theta;
    s_last_feather = s_feather;
    s_prev_t = t_ms;
    s_have_prev = true;

    if (!was_finish || !s_finish.valid) {
        return false;
    }

    if (s_stroke_idx < 65535) {
        s_stroke_idx++;
    }
    rowing_stroke_t stroke = {
        .stroke_idx = s_stroke_idx,
        .sample_index = s_catch_index,
        .catch_deg = s_catch.theta,
        .finish_deg = s_finish.theta,
        .arc_deg = s_finish.theta - s_catch.theta,
        .spm = 0.0f,
        .drive_ms = 0,
        .zeroed = s_zeroed,
        .feather_trusted = s_feather_trusted,
    };
    double drive = s_finish.t - s_catch.t;
    if (drive > 0.0 && drive < 10000.0) {
        stroke.drive_ms = (uint16_t)llround(drive);
    }
    if (s_have_prev_catch) {
        double period = s_catch.t - s_prev_catch_t;
        if (period > 300.0 && period < 10000.0) {
            stroke.spm = (float)(60000.0 / period);
        }
    }
    if (out) {
        *out = stroke;
    }
    if (s_cb) {
        s_cb(&stroke);
    }
#ifndef ROWPOD_HOST
    ESP_LOGI(TAG, "stroke %u catch=%.1f finish=%.1f arc=%.1f spm=%.1f",
             (unsigned)stroke.stroke_idx, (double)stroke.catch_deg,
             (double)stroke.finish_deg, (double)stroke.arc_deg, (double)stroke.spm);
#endif
    return true;
}

bool rowing_metrics_push(uint32_t sample_index, float ax_g, float ay_g, float az_g,
                         float gx_dps, float gy_dps, float gz_dps, uint32_t t_ms,
                         rowing_stroke_t *out)
{
    return rowing_metrics_push_ms(sample_index, ax_g, ay_g, az_g,
                                  gx_dps, gy_dps, gz_dps, (double)t_ms, out);
}
