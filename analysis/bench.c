/* Cost of the playback kernel: bank of decaying phasors, stereo out. */
#include <stdio.h>
#include <time.h>
#include <math.h>
#define N 16384          /* modes active at once */
#define BLK 64
static float re[N], im[N], cr[N], ci[N], gl[N], gr[N], gl2[N], gr2[N];
int main(void) {
    for (int i = 0; i < N; i++) {
        float w = 0.001f + 2.0f * i / N, r = 0.99999f;
        cr[i] = r * cosf(w); ci[i] = r * sinf(w); re[i] = 1; im[i] = 0;
        gl[i] = gr[i] = gl2[i] = gr2[i] = 1e-4f;
    }
    float L[BLK], R[BLK], sink = 0; int blocks = 44100 / BLK;
    struct timespec a, b; clock_gettime(CLOCK_MONOTONIC, &a);
    for (int k = 0; k < blocks; k++) {
        for (int n = 0; n < BLK; n++) {
            float l = 0, rr = 0;
            #pragma omp simd reduction(+:l,rr)
            for (int i = 0; i < N; i++) {
                float x = re[i] * cr[i] - im[i] * ci[i], y = re[i] * ci[i] + im[i] * cr[i];
                re[i] = x; im[i] = y;
                l += gl[i] * x + gl2[i] * y; rr += gr[i] * x + gr2[i] * y;
            }
            L[n] = l; R[n] = rr;
        }
        sink += L[0] + R[BLK - 1];
    }
    clock_gettime(CLOCK_MONOTONIC, &b);
    double s = (b.tv_sec - a.tv_sec) + 1e-9 * (b.tv_nsec - a.tv_nsec);
    printf("%d modes, 1 s of stereo audio in %.3f s = %.1f%% of one core (%g)\n", N, s, 100 * s, sink);
}
