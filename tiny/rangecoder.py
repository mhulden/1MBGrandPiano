"""Adaptive binary range coder (the LZMA scheme) and number binarisations on top of it.

The decoder is small on purpose: tinyplayer.js carries a line-for-line port.
"""
import math
PROB_BITS, MOVE = 11, 5
ONE = 1 << PROB_BITS
TOP = 1 << 24
M32 = 0xFFFFFFFF


class Encoder:
    def __init__(self):
        self.low, self.range, self.cache, self.csize, self.out = 0, M32, 0, 1, bytearray()
        self.cat, self.cost = None, {}      # bits spent per category, for reports

    def _shift(self):
        if self.low < 0xFF000000 or self.low >= 1 << 32:
            carry = self.low >> 32
            c = self.cache
            while True:
                self.out.append((c + carry) & 255)
                c = 255
                self.csize -= 1
                if self.csize == 0:
                    break
            self.cache = (self.low >> 24) & 255
        self.csize += 1
        self.low = (self.low & 0x00FFFFFF) << 8

    def bit(self, probs, i, b):
        p = probs[i]
        if self.cat is not None:
            self.cost[self.cat] = self.cost.get(self.cat, 0) - math.log2((p if b == 0 else ONE - p) / ONE)
        bound = (self.range >> PROB_BITS) * p
        if b == 0:
            self.range = bound; probs[i] = p + ((ONE - p) >> MOVE)
        else:
            self.low += bound; self.range -= bound; probs[i] = p - (p >> MOVE)
        while self.range < TOP:
            self.range = (self.range << 8) & M32
            self._shift()

    def direct(self, v, n):
        if self.cat is not None:
            self.cost[self.cat] = self.cost.get(self.cat, 0) + n
        for k in range(n - 1, -1, -1):
            self.range >>= 1
            if (v >> k) & 1:
                self.low += self.range
            while self.range < TOP:
                self.range = (self.range << 8) & M32
                self._shift()

    def finish(self):
        for _ in range(5):
            self._shift()
        return bytes(self.out[1:])          # the first byte is always 0


class Decoder:
    def __init__(self, data, pos=0):
        self.d, self.p = data, pos
        self.range, self.code = M32, 0
        for _ in range(4):
            self.code = self.code << 8 | self._byte()

    def _byte(self):
        b = self.d[self.p] if self.p < len(self.d) else 0
        self.p += 1
        return b

    def bit(self, probs, i):
        p = probs[i]
        bound = (self.range >> PROB_BITS) * p
        if self.code < bound:
            self.range = bound; probs[i] = p + ((ONE - p) >> MOVE); b = 0
        else:
            self.code -= bound; self.range -= bound; probs[i] = p - (p >> MOVE); b = 1
        while self.range < TOP:
            self.range = (self.range << 8) & M32
            self.code = ((self.code << 8) | self._byte()) & M32
        return b

    def direct(self, n):
        v = 0
        for _ in range(n):
            self.range >>= 1
            if self.code >= self.range:
                self.code -= self.range; b = 1
            else:
                b = 0
            v = v << 1 | b
            while self.range < TOP:
                self.range = (self.range << 8) & M32
                self.code = ((self.code << 8) | self._byte()) & M32
        return v


# ---- numbers --------------------------------------------------------------
# A "uint model" codes v >= 0 as Elias-gamma: the length of v+1 in unary with adaptive
# bits, then its bits below the leading one; the first two of them adaptive too.
LEN, TOPBITS = 24, 2

def new_uint(contexts=1):
    return [dict(len=[ONE // 2] * (LEN * contexts), mant=[ONE // 2] * (LEN * 4 * contexts), contexts=contexts)]

class Uint:
    def __init__(self, contexts=1):
        self.n = contexts
        self.len = [ONE // 2] * (LEN * contexts)
        self.mant = [ONE // 2] * (LEN * 4 * contexts)

    def put(self, enc, v, ctx=0):
        x = int(v) + 1
        nb = x.bit_length() - 1
        for i in range(nb):
            enc.bit(self.len, ctx * LEN + i, 1)
        if nb < LEN - 1:
            enc.bit(self.len, ctx * LEN + nb, 0)
        node = 1
        for k in range(nb - 1, -1, -1):
            b = (x >> k) & 1
            if nb - 1 - k < TOPBITS:
                enc.bit(self.mant, (ctx * LEN + nb) * 4 + node, b)
                node = node * 2 + b if node < 2 else node
                node = min(node, 3)
            else:
                enc.direct(b, 1)

    def get(self, dec, ctx=0):
        nb = 0
        while nb < LEN - 1 and dec.bit(self.len, ctx * LEN + nb):
            nb += 1
        x, node = 1, 1
        for k in range(nb - 1, -1, -1):
            if nb - 1 - k < TOPBITS:
                b = dec.bit(self.mant, (ctx * LEN + nb) * 4 + node)
                node = node * 2 + b if node < 2 else node
                node = min(node, 3)
            else:
                b = dec.direct(1)
            x = x << 1 | b
        return x - 1


def zig(v):
    return 2 * v if v >= 0 else -2 * v - 1

def unzig(u):
    return u >> 1 if not u & 1 else -((u + 1) >> 1)
