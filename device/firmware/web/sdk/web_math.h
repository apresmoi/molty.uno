/* web_math.h: the float maths of a computer build (build.sh host and test, forced in with -include), the same on every
 * machine. Each libm writes its own sinf, expf, powf: Apple's and glibc's differ in the last bit now and then, a cell's
 * level then rounds the other way and a host test's numbers move with the machine (waves_test's device cost read 6% of
 * frames over 34 ms on Linux, 3% on a Mac). Here each one is the double function rounded to float: both libms give the
 * double to within an ulp, so the float is the correctly rounded one on both. Not in the device build (newlib) or the
 * module (build.sh wasm: emscripten's libm, checked against the native build by make web-molty-test). */
#ifndef WEB_MATH_H
#define WEB_MATH_H
#include <math.h>

#define WEB_MATH_1(fn) static inline float web_##fn##f(float x) { return (float)fn((double)x); }
#define WEB_MATH_2(fn) static inline float web_##fn##f(float x, float y) { return (float)fn((double)x, (double)y); }
WEB_MATH_1(sin) WEB_MATH_1(cos) WEB_MATH_1(tan) WEB_MATH_1(asin) WEB_MATH_1(acos) WEB_MATH_1(atan)
WEB_MATH_1(exp) WEB_MATH_1(exp2) WEB_MATH_1(log) WEB_MATH_1(log2) WEB_MATH_1(tanh) WEB_MATH_1(cbrt)
WEB_MATH_2(atan2) WEB_MATH_2(pow) WEB_MATH_2(hypot)
#undef WEB_MATH_1
#undef WEB_MATH_2

#define sinf   web_sinf
#define cosf   web_cosf
#define tanf   web_tanf
#define asinf  web_asinf
#define acosf  web_acosf
#define atanf  web_atanf
#define expf   web_expf
#define exp2f  web_exp2f
#define logf   web_logf
#define log2f  web_log2f
#define tanhf  web_tanhf
#define cbrtf  web_cbrtf
#define atan2f web_atan2f
#define powf   web_powf
#define hypotf web_hypotf
#endif
