CC      ?= cc
CFLAGS  ?= -O3 -ffast-math
CFLAGS  += -std=c99 -Wall -Wextra -fopenmp-simd -Iengine -fPIC
# libopus: use pkg-config if the development package is there, else the runtime library
OPUS    := $(shell pkg-config --libs opus 2>/dev/null || echo -l:libopus.so.0)
LDLIBS  := $(OPUS) -lm

comma   := ,
ENGINE  := engine/pm_model.o engine/pm_engine.o engine/pm_codec.o engine/pm_resonance.o

all: build/libpianomodel.a build/pm_render build/pm_play

build:
	mkdir -p build

$(ENGINE): engine/pianomodel.h engine/pm_internal.h

build/libpianomodel.a: $(ENGINE) | build
	$(AR) rcs $@ $^

build/pm_render: tools/pm_render.c build/libpianomodel.a engine/pianomodel.h
	$(CC) $(CFLAGS) $< build/libpianomodel.a $(LDLIBS) -o $@

build/pm_play: tools/pm_play.c build/libpianomodel.a engine/pianomodel.h
	$(CC) $(CFLAGS) -D_DEFAULT_SOURCE $< build/libpianomodel.a $(LDLIBS) -lasound -o $@

# sanitizer build of the engine, abused by tools/pm_stress.c
check: out/splendid.pmod | build
	$(CC) -std=c99 -g -O1 -Wall -Wextra -fopenmp-simd -Iengine -fsanitize=address,undefined \
	  -fno-sanitize-recover=all tools/pm_stress.c engine/*.c $(LDLIBS) -o build/pm_stress
	build/pm_stress out/splendid.pmod

# browser player: web/ is self-contained once the model is copied into it
web: web/splendid.pmod web/pianomodel.wasm

# the C engine for the browser: needs clang, lld, wasi-libc, libclang-rt-18-dev-wasm32
WASM_CC     ?= clang
WASM_EXPORT := malloc free pm_model_load pm_model_free pm_engine_create pm_engine_free \
  pm_engine_note_on pm_engine_note_off pm_engine_sustain pm_engine_sostenuto pm_engine_soft pm_engine_all_notes_off pm_engine_reset \
  pm_engine_render pm_engine_active_voices pm_engine_is_silent pm_engine_set_param
WASM_SRC    := $(ENGINE:.o=.c) web/pm_web.c

web/pianomodel.wasm: $(WASM_SRC) engine/pianomodel.h engine/pm_internal.h
	$(WASM_CC) --target=wasm32-wasi -O3 -ffast-math -msimd128 -fopenmp-simd -std=c99 -Wall -Wextra \
	  -DPM_EXTERNAL_OPUS -Iengine -mexec-model=reactor $(addprefix -Wl$(comma)--export=,$(WASM_EXPORT)) \
	  -Wl,--strip-all $(WASM_SRC) -lm -o $@

web/splendid.pmod: out/splendid.pmod
	cp $< $@

serve: web
	python3 -m http.server 8000 --bind 127.0.0.1 --directory web

web-check: build/pm_render out/splendid.pmod web/pianomodel.wasm
	node web/test.mjs

clean:
	rm -rf build $(ENGINE)

.PHONY: all check clean web serve web-check
