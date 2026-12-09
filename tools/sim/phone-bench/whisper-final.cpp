#include "whisper.h"
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>

int main(int argc, char **argv) {
    if (argc < 2 || argc > 3) return 1;
    const int audio_context = argc == 3 ? std::atoi(argv[2]) : -1;
    auto context = whisper_context_default_params();
    context.use_gpu = false;
    auto *model = whisper_init_from_file_with_params(argv[1], context);
    if (!model) return 2;
    auto params = whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
    params.language = "es";
    params.n_threads = 5;
    params.no_context = true;
    params.no_timestamps = false;
    params.max_tokens = 48;
    params.print_progress = false;
    params.print_realtime = false;
    params.print_timestamps = false;
    params.temperature_inc = 0;
    params.initial_prompt = "Molty. PR, deploy, build, repo, commit, pull request, logs.";
    std::puts("ready");
    std::fflush(stdout);
    uint32_t size;
    while (std::fread(&size, sizeof(size), 1, stdin) == 1) {
        if (!size || size % 2 || size > 320000) return 3;
        std::vector<int16_t> pcm(size / 2);
        if (std::fread(pcm.data(), 1, size, stdin) != size) return 4;
        std::vector<float> audio(pcm.begin(), pcm.end());
        for (auto &sample : audio) sample /= 32768.0f;
        // A short context speeds up a final segment. Pass 0 for Whisper's default.
        params.audio_ctx = audio_context < 0 ? (audio.size() + 319) / 320 + 64 : audio_context;
        std::string text;
        if (whisper_full(model, params, audio.data(), audio.size()) == 0) {
            for (int i = 0; i < whisper_full_n_segments(model); ++i) text += whisper_full_get_segment_text(model, i);
        }
        auto length = static_cast<uint32_t>(text.size());
        std::fwrite(&length, sizeof(length), 1, stdout);
        std::fwrite(text.data(), 1, text.size(), stdout);
        std::fflush(stdout);
    }
    whisper_free(model);
}
