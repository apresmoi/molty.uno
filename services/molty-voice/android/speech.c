// Loopback speech service for the USB phone tier.
#include "c-api.h"
#include <arpa/inet.h>
#include <ctype.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

static const SherpaOnnxOnlineRecognizer *ears[2];
static const SherpaOnnxOfflineRecognizer *refiner;  // Parakeet: the final pass for both languages
// A voice is a Piper model or a reference clip for the Pocket models. Each language speaks with its chosen one.
typedef struct {
    char name[64];
    const SherpaOnnxOfflineTts *piper;
    const SherpaOnnxWave *clip;
} Voice;
// Pocket per language: a clip speaks English with the first and Spanish with the second, when the pack has it.
static const SherpaOnnxOfflineTts *pocket[2];
static Voice voices[12];
static int voice_count, chosen[2];
static pthread_mutex_t stt_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t tts_lock = PTHREAD_MUTEX_INITIALIZER;

static int packet(FILE *io, const void *data, uint32_t size) {
    return fwrite(&size, sizeof(size), 1, io) == 1 &&
           fwrite(data, 1, size, io) == size && fflush(io) == 0;
}

static int recognize(FILE *io, const SherpaOnnxOnlineRecognizer *model,
                     const SherpaOnnxOnlineStream *stream, const float *samples, unsigned count) {
    pthread_mutex_lock(&stt_lock);
    if (count) {
        SherpaOnnxOnlineStreamAcceptWaveform(stream, 16000, samples, count);
    } else {
        // Give the final Zipformer chunk its right context.
        SherpaOnnxOnlineStreamAcceptWaveform(stream, 16000, samples, 8000);
        SherpaOnnxOnlineStreamAcceptWaveform(stream, 16000, samples, 8000);
        SherpaOnnxOnlineStreamInputFinished(stream);
    }
    while (SherpaOnnxIsOnlineStreamReady(model, stream)) SherpaOnnxDecodeOnlineStream(model, stream);
    const SherpaOnnxOnlineRecognizerResult *result = SherpaOnnxGetOnlineStreamResult(model, stream);
    pthread_mutex_unlock(&stt_lock);
    int ok = packet(io, result->json, strlen(result->json));
    SherpaOnnxDestroyOnlineRecognizerResult(result);
    return ok;
}

static void listen_turn(FILE *io) {
    const SherpaOnnxOnlineStream *en = SherpaOnnxCreateOnlineStream(ears[0]);
    const SherpaOnnxOnlineStream *es = SherpaOnnxCreateOnlineStream(ears[1]);
    int16_t pcm[8192];
    float samples[8192];
    uint32_t size;
    while (fread(&size, sizeof(size), 1, io) == 1) {
        if (size > sizeof(pcm) || size % 2 || fread(pcm, 1, size, io) != size) break;
        unsigned count = size / 2;
        for (unsigned i = 0; i < count; ++i) samples[i] = pcm[i] / 32768.0f;
        if (!count) memset(samples, 0, sizeof(samples));
        if (!recognize(io, ears[0], en, samples, count) ||
            !recognize(io, ears[1], es, samples, count) || !count) break;
    }
    SherpaOnnxDestroyOnlineStream(en);
    SherpaOnnxDestroyOnlineStream(es);
}

static void refine(FILE *io, const SherpaOnnxOfflineRecognizer *model) {
    if (!model) return;
    uint32_t size;
    if (fread(&size, sizeof(size), 1, io) != 1 || size == 0 || size % 2 || size > 16000 * 2 * 10) return;
    int16_t *pcm = malloc(size);
    uint32_t count = size / sizeof(*pcm);
    float *samples = malloc(count * sizeof(*samples));
    if (pcm && samples && fread(pcm, 1, size, io) == size) {
        for (uint32_t i = 0; i < count; i++) samples[i] = pcm[i] / 32768.0f;
        pthread_mutex_lock(&stt_lock);
        const SherpaOnnxOfflineStream *stream = SherpaOnnxCreateOfflineStream(model);
        SherpaOnnxAcceptWaveformOffline(stream, 16000, samples, count);
        SherpaOnnxDecodeOfflineStream(model, stream);
        const SherpaOnnxOfflineRecognizerResult *result = SherpaOnnxGetOfflineStreamResult(stream);
        SherpaOnnxDestroyOfflineStream(stream);
        pthread_mutex_unlock(&stt_lock);
        packet(io, result->text, strlen(result->text));
        SherpaOnnxDestroyOfflineRecognizerResult(result);
    }
    free(pcm);
    free(samples);
}

static int tts_rate = 24000;

typedef struct {
    FILE *io;
    const SherpaOnnxLinearResampler *resampler;
} SpeechOutput;

static int send_audio(SpeechOutput *out, const float *samples, int32_t count, int flush) {
    if (!out->resampler) return count == 0 || packet(out->io, samples, count * sizeof(float));
    const SherpaOnnxResampleOut *pcm =
        SherpaOnnxLinearResamplerResample(out->resampler, samples, count, flush);
    if (!pcm) return 0;
    int ok = pcm->n == 0 || packet(out->io, pcm->samples, pcm->n * sizeof(float));
    SherpaOnnxLinearResamplerResampleFree(pcm);
    return ok;
}

static int32_t emit(const float *samples, int32_t count, float progress, void *arg) {
    (void)progress;
    return send_audio(arg, samples, count, 0);
}

static const SherpaOnnxOfflineTts *load_piper(const char *voice) {
    char model[96] = "daniela/es_AR-daniela-high.onnx", tokens[96] = "daniela/tokens.txt";
    if (strcmp(voice, "daniela")) {
        snprintf(model, sizeof(model), "voices/%s/model.onnx", voice);
        snprintf(tokens, sizeof(tokens), "voices/%s/tokens.txt", voice);
    }
    if (access(model, R_OK) || access(tokens, R_OK)) return NULL;
    SherpaOnnxOfflineTtsConfig cfg = {0};
    cfg.model.num_threads = 5;
    cfg.model.vits.model = model;
    cfg.model.vits.tokens = tokens;
    cfg.model.vits.data_dir = "daniela/espeak-ng-data";
    return SherpaOnnxCreateOfflineTts(&cfg);
}

// Finds a voice by name, loading it on first use: a Piper model, voices/<name>.wav or <name>.wav. Holds tts_lock.
static int find_voice(const char *name) {
    for (int i = 0; i < voice_count; i++) if (!strcmp(voices[i].name, name)) return i;
    if (voice_count == sizeof(voices) / sizeof(voices[0])) return -1;
    Voice voice = {.piper = load_piper(name)};
    if (!voice.piper) {
        char path[96];
        snprintf(path, sizeof(path), "voices/%s.wav", name);
        if (access(path, R_OK)) snprintf(path, sizeof(path), "%s.wav", name);
        if (!access(path, R_OK)) voice.clip = SherpaOnnxReadWave(path);
        if (!voice.clip) return -1;
    }
    snprintf(voice.name, sizeof(voice.name), "%s", name);
    voices[voice_count] = voice;
    return voice_count++;
}

// The Spanish Pocket model never saw some characters (its bundle's replace_characters): drop them, dashes become
// commas, curly quotes plain ones, and a line ends with punctuation. The line buffer has room for one more byte.
static void spanish_prompt(char *line) {
    static const char *drop[] = {"\xc2\xbf", "\xc2\xa1", "\xc2\xab", "\xc2\xbb", "\xe2\x80\x9c", "\xe2\x80\x9d",
                                 "\xe2\x80\x9e", "\"", "(", ")", "[", "]"};
    char *out = line;
    for (const char *in = line; *in;) {
        size_t skip = 0;
        for (size_t i = 0; i < sizeof(drop) / sizeof(drop[0]) && !skip; i++)
            if (!strncmp(in, drop[i], strlen(drop[i]))) skip = strlen(drop[i]);
        if (skip) { in += skip; continue; }
        if (!strncmp(in, "\xe2\x80\x93", 3)) { *out++ = ','; in += 3; continue; }
        if (!strncmp(in, "\xe2\x80\x98", 3) || !strncmp(in, "\xe2\x80\x99", 3)) { *out++ = '\''; in += 3; continue; }
        *out++ = *in++;
    }
    while (out > line && out[-1] == ' ') out--;
    if (out > line && (isalnum((unsigned char)out[-1]) || (unsigned char)out[-1] >= 0x80)) *out++ = '.';
    *out = 0;
}

static int read_name(FILE *io, char *name, uint32_t capacity) {
    uint32_t size;
    if (fread(&size, sizeof(size), 1, io) != 1 || size == 0 || size >= capacity ||
        fread(name, 1, size, io) != size || !isalnum((unsigned char)name[0])) return 0;
    for (uint32_t i = 0; i < size; i++) {
        if (!isalnum((unsigned char)name[i]) && name[i] != '-' && name[i] != '_') return 0;
    }
    name[size] = 0;
    return 1;
}

// Speaks one line in the language's chosen voice, or in the named voice for a preview (voice < 0 reads the
// language, E or S, then the name).
static void speak(FILE *io, int voice, int spanish) {
    char name[64];
    if (voice < 0) {
        int language = fgetc(io);
        if ((language != 'E' && language != 'S') || !read_name(io, name, sizeof(name))) return;
        spanish = language == 'S';
    }
    uint32_t size;
    char line[8194];
    if (fread(&size, sizeof(size), 1, io) != 1 || size == 0 || size >= sizeof(line) - 1 ||
        fread(line, 1, size, io) != size) return;
    line[size] = 0;
    pthread_mutex_lock(&tts_lock);
    if (voice < 0) voice = find_voice(name);
    if (voice < 0) {
        pthread_mutex_unlock(&tts_lock);
        return;
    }
    const uint32_t rate = tts_rate;
    if (!packet(io, &rate, sizeof(rate))) {
        pthread_mutex_unlock(&tts_lock);
        return;
    }
    const Voice *chosen_voice = &voices[voice];
    const SherpaOnnxOfflineTts *tts = chosen_voice->piper ? chosen_voice->piper
                                    : pocket[spanish && pocket[1]];
    SherpaOnnxGenerationConfig cfg = {.speed = 1};
    char extra[192];
    if (chosen_voice->clip) {
        if (tts == pocket[1]) spanish_prompt(line);
        // Pocket keeps sampling when its end token lands on the first frame, so a one-word line
        // could run for half a minute. Cap the frames (12.5 per second) by the words in the line.
        int words = 0;
        for (const char *c = line; *c; c++) words += c[0] != ' ' && (c == line || c[-1] == ' ');
        // Stream: first audio after two frames, then six at a time (pocket-stream.patch in this folder).
        int n = snprintf(extra, sizeof(extra), "{\"max_frames\": %d, \"first_chunk_size\": 2, \"chunk_size\": 6",
                         words * 7 + 16 < 500 ? words * 7 + 16 : 500);
        // Spanish follows its model's own generation settings (bundle.json and pocket_tts).
        if (tts == pocket[1])
            n += snprintf(extra + n, sizeof(extra) - n, ", \"temperature\": 0.3, \"min_frames_before_eos\": 6, "
                          "\"frames_after_eos\": %d", words <= 4 ? 5 : 3);
        snprintf(extra + n, sizeof(extra) - n, "}");
        cfg.extra = extra;
        cfg.reference_audio = chosen_voice->clip->samples;
        cfg.reference_audio_len = chosen_voice->clip->num_samples;
        cfg.reference_sample_rate = chosen_voice->clip->sample_rate;
    }
    int source_rate = SherpaOnnxOfflineTtsSampleRate(tts);
    SpeechOutput out = {.io = io};
    if (source_rate != tts_rate) {
        out.resampler = SherpaOnnxCreateLinearResampler(source_rate, tts_rate, 0, 0);
        if (!out.resampler) {
            pthread_mutex_unlock(&tts_lock);
            return;
        }
    }
    const SherpaOnnxGeneratedAudio *audio = SherpaOnnxOfflineTtsGenerateWithConfig(tts, line, &cfg, emit, &out);
    pthread_mutex_unlock(&tts_lock);
    if (audio) {
        SherpaOnnxDestroyOfflineTtsGeneratedAudio(audio);
        const float empty = 0;
        if (send_audio(&out, &empty, 0, 1)) packet(io, "", 0);
    }
    if (out.resampler) SherpaOnnxDestroyLinearResampler(out.resampler);
}

// Picks a language's voice: one byte, E or S, then the voice name. Loaded voices stay for previews and switches back.
static void select_voice(FILE *io) {
    char name[64];
    int language = fgetc(io);
    if ((language != 'E' && language != 'S') || !read_name(io, name, sizeof(name))) return;
    pthread_mutex_lock(&tts_lock);
    int voice = find_voice(name);
    if (voice >= 0) chosen[language == 'S'] = voice;
    pthread_mutex_unlock(&tts_lock);
    const char *kind = voice < 0 ? "missing" : voices[voice].piper ? "piper" : "pocket";
    packet(io, kind, strlen(kind));
}

static void *serve(void *arg) {
    int fd = (int)(intptr_t)arg;
    FILE *io = fdopen(fd, "r+");
    if (!io) {
        close(fd);
        return NULL;
    }
    setvbuf(io, NULL, _IONBF, 0);
    switch (fgetc(io)) {
        case 'H': packet(io, refiner ? "phone-5" : "phone-2", sizeof("phone-5") - 1); break;
        case 'V': select_voice(io); break;
        case 'L': listen_turn(io); break;
        case 'Q': refine(io, refiner); break;
        case 'E': speak(io, chosen[0], 0); break;
        case 'S': speak(io, chosen[1], 1); break;
        case 'P': speak(io, -1, 0); break;
    }
    fclose(io);
    return NULL;
}

static const SherpaOnnxOnlineRecognizer *load_ears(int spanish) {
    SherpaOnnxOnlineRecognizerConfig cfg = {0};
    cfg.feat_config.sample_rate = 16000;
    cfg.feat_config.feature_dim = 80;
    cfg.model_config.num_threads = 2;
    cfg.model_config.tokens = spanish ? "es/tokens.txt" : "en/tokens.txt";
    cfg.model_config.transducer.encoder = spanish ? "es/encoder.onnx" : "en/encoder.onnx";
    cfg.model_config.transducer.decoder = spanish ? "es/decoder.onnx" : "en/decoder.onnx";
    cfg.model_config.transducer.joiner = spanish ? "es/joiner.onnx" : "en/joiner.onnx";
    cfg.decoding_method = "greedy_search";
    return SherpaOnnxCreateOnlineRecognizer(&cfg);
}

static const SherpaOnnxOfflineRecognizer *load_refiner(void) {
    if (access("parakeet/encoder.int8.onnx", R_OK) ||
        access("parakeet/decoder.int8.onnx", R_OK) ||
        access("parakeet/joiner.int8.onnx", R_OK) ||
        access("parakeet/tokens.txt", R_OK)) return NULL;
    SherpaOnnxOfflineRecognizerConfig cfg = {0};
    cfg.feat_config.sample_rate = 16000;
    cfg.feat_config.feature_dim = 80;
    cfg.model_config.num_threads = 4;
    cfg.model_config.model_type = "nemo_transducer";
    cfg.model_config.tokens = "parakeet/tokens.txt";
    cfg.model_config.transducer.encoder = "parakeet/encoder.int8.onnx";
    cfg.model_config.transducer.decoder = "parakeet/decoder.int8.onnx";
    cfg.model_config.transducer.joiner = "parakeet/joiner.int8.onnx";
    cfg.decoding_method = "greedy_search";
    return SherpaOnnxCreateOfflineRecognizer(&cfg);
}

// One language's Pocket model from its folder; NULL when the pack lacks it.
static const SherpaOnnxOfflineTts *load_pocket(const char *folder) {
    char path[7][64];
    const char *files[] = {"lm_flow.int8.onnx", "lm_main.int8.onnx", "encoder.onnx", "decoder.int8.onnx",
                           "text_conditioner.onnx", "vocab.json", "token_scores.json"};
    for (int i = 0; i < 7; i++) {
        snprintf(path[i], sizeof(path[i]), "%s/%s", folder, files[i]);
        if (access(path[i], R_OK)) return NULL;
    }
    SherpaOnnxOfflineTtsConfig cfg = {0};
    cfg.model.num_threads = 3;
    cfg.model.pocket.lm_flow = path[0];
    cfg.model.pocket.lm_main = path[1];
    cfg.model.pocket.encoder = path[2];
    cfg.model.pocket.decoder = path[3];
    cfg.model.pocket.text_conditioner = path[4];
    cfg.model.pocket.vocab_json = path[5];
    cfg.model.pocket.token_scores_json = path[6];
    cfg.model.pocket.voice_embedding_cache_capacity = 4; // Keep a few voices' conditioning for switches and previews.
    return SherpaOnnxCreateOfflineTts(&cfg);
}

int main(int argc, char **argv) {
    int port = argc > 1 ? atoi(argv[1]) : 18081;
    if (argc > 2) tts_rate = atoi(argv[2]);
    if (port < 1 || port > 65535 || (tts_rate != 16000 && tts_rate != 24000)) return 1;
    signal(SIGPIPE, SIG_IGN);
    ears[0] = load_ears(0);
    ears[1] = load_ears(1);
    refiner = load_refiner();
    pocket[0] = load_pocket("pocket");
    pocket[1] = load_pocket("pocket-es");
    chosen[0] = pocket[0] ? find_voice("alba") : -1;
    chosen[1] = pocket[1] ? find_voice("lola") : -1;
    if (chosen[1] < 0) chosen[1] = find_voice("daniela");
    if (!ears[0] || !ears[1] || !pocket[0] || chosen[0] < 0 || chosen[1] < 0) return 1;

    int server = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in addr = {.sin_family = AF_INET, .sin_port = htons(port),
                              .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
    int reuse = 1;
    if (server < 0 || setsockopt(server, SOL_SOCKET, SO_REUSEADDR, &reuse, sizeof(reuse)) ||
        bind(server, (struct sockaddr *)&addr, sizeof(addr)) || listen(server, 8)) {
        perror("speech listener");
        return 1;
    }
    fprintf(stderr, "phone speech ready\n");
    int fd;
    while ((fd = accept(server, NULL, NULL)) >= 0) {
        pthread_t thread;
        if (pthread_create(&thread, NULL, serve, (void *)(intptr_t)fd)) close(fd);
        else pthread_detach(thread);
    }
    perror("accept");
    return 1;
}
