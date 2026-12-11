/* What the WebAssembly build of the engine needs besides the engine itself.
 * Browsers decode Opus themselves, asynchronously, so the page does it before
 * loading and hands over the result here instead of libopus being linked in. */
#include "pm_internal.h"

/* JavaScript: copy the next sample's decoded audio to `pcm` (room for `frames`
 * stereo frames) and return how many frames it had. Samples load in file order. */
__attribute__((import_module("env"), import_name("decoded_attack")))
int host_decoded_attack(float *pcm, int frames);

int pm_opus_decode(const uint8_t *packets, size_t bytes, int n_packets, float *pcm)
{
    (void)packets;
    (void)bytes;
    return host_decoded_attack(pcm, 960 * n_packets);
}
