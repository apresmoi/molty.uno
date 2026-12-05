// Streaming on-device speech to text on macOS, fed from WAV files at real time.
//   stt_stream <analyzer|dictation|sf> <tail_ms> <runs> <file.wav>...
// analyzer  = SpeechAnalyzer + SpeechTranscriber (macOS 26)
// dictation = SpeechAnalyzer + DictationTranscriber (macOS 26, the older dictation model behind the new API)
// sf        = SFSpeechRecognizer with requiresOnDeviceRecognition (macOS 10.15+)
// Each file is streamed in 20 ms chunks at real time, followed by <tail_ms> of silence (what an endpointer
// would wait before declaring end of turn), then the stream is finalized.
// One JSON line per run: ms are measured from the moment the last speech sample was fed (end of speech).
//   text_ms     first moment the running transcript (volatile + final) equaled the final transcript
//   final_ms    moment the final transcript arrived (after finalize)
import AVFoundation
import Foundation
import Speech

let chunk = 320  // 20 ms at 16 kHz

func readWav(_ path: String) -> [Float] {
    let f = try! AVAudioFile(forReading: URL(fileURLWithPath: path), commonFormat: .pcmFormatFloat32, interleaved: false)
    let buf = AVAudioPCMBuffer(pcmFormat: f.processingFormat, frameCapacity: AVAudioFrameCount(f.length))!
    try! f.read(into: buf)
    precondition(f.processingFormat.sampleRate == 16000 && f.processingFormat.channelCount == 1, "want 16 kHz mono")
    return Array(UnsafeBufferPointer(start: buf.floatChannelData![0], count: Int(buf.frameLength)))
}

let src = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false)!

func pcm(_ s: ArraySlice<Float>, to fmt: AVAudioFormat) -> AVAudioPCMBuffer {
    let b = AVAudioPCMBuffer(pcmFormat: src, frameCapacity: AVAudioFrameCount(s.count))!
    b.frameLength = AVAudioFrameCount(s.count)
    s.withUnsafeBufferPointer { b.floatChannelData![0].update(from: $0.baseAddress!, count: s.count) }
    if fmt == src { return b }
    let conv = AVAudioConverter(from: src, to: fmt)!
    let ratio = fmt.sampleRate / 16000
    let out = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(Double(s.count) * ratio) + 16)!
    var fed = false
    var err: NSError?
    conv.convert(to: out, error: &err) { _, status in
        if fed { status.pointee = .noDataNow; return nil }
        fed = true; status.pointee = .haveData; return b
    }
    return out
}

let clock = ContinuousClock()

/// Feeds samples at real time; returns the instant the last speech sample went in.
func stream(_ speech: [Float], tailMs: Int, push: (ArraySlice<Float>) -> Void) async -> ContinuousClock.Instant {
    let all = speech + [Float](repeating: 0, count: tailMs * 16)
    let t0 = clock.now
    var eos = t0
    var i = 0
    while i < all.count {
        let j = min(i + chunk, all.count)
        try? await clock.sleep(until: t0 + .microseconds(i * 1_000_000 / 16000))
        push(all[i..<j])
        if j >= speech.count && i < speech.count { eos = clock.now }
        i = j
    }
    return eos
}

func ms(_ d: Duration) -> Double { Double(d.components.seconds) * 1000 + Double(d.components.attoseconds) / 1e15 }

nonisolated(unsafe) var reporting = false

func emit(_ file: String, _ engine: String, _ tail: Int, _ text: String, _ textMs: Double?, _ finalMs: Double, _ onDevice: Bool) {
    guard reporting else { return }
    let o: [String: Any] = ["file": file, "engine": engine, "tail_ms": tail, "text": text,
                            "text_ms": textMs ?? NSNull(), "final_ms": finalMs, "on_device": onDevice]
    print(String(data: try! JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]), encoding: .utf8)!)
    fflush(stdout)
}

final class Log: @unchecked Sendable {
    let lock = NSLock()
    var events: [(ContinuousClock.Instant, String)] = []  // running transcript over time
    func add(_ s: String) { lock.lock(); events.append((clock.now, s)); lock.unlock() }
    func textReady(_ final: String, after eos: ContinuousClock.Instant) -> Double? {
        lock.lock(); defer { lock.unlock() }
        // the earliest moment from which the running transcript stayed equal to the final one
        var ready: ContinuousClock.Instant? = nil
        for (t, s) in events { if norm(s) == norm(final) { if ready == nil { ready = t } } else { ready = nil } }
        return ready.map { ms($0 - eos) }
    }
}

func norm(_ s: String) -> String {
    s.lowercased().unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) || $0 == " " }
        .map(String.init).joined().split(separator: " ").joined(separator: " ")
}

func runAnalyzer(_ engine: String, _ file: String, _ tail: Int) async throws {
    let locale = Locale(identifier: "en-US")
    let module: any SpeechModule
    let results: AsyncThrowingStream<(String, Bool), Error>
    if engine == "dictation" {
        let m = DictationTranscriber(locale: locale, contentHints: [], transcriptionOptions: [], reportingOptions: [.volatileResults], attributeOptions: [])
        module = m
        results = AsyncThrowingStream { c in Task { do { for try await r in m.results { c.yield((String(r.text.characters), r.isFinal)) }; c.finish() } catch { c.finish(throwing: error) } } }
    } else {
        let m = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults, .fastResults], attributeOptions: [])
        module = m
        results = AsyncThrowingStream { c in Task { do { for try await r in m.results { c.yield((String(r.text.characters), r.isFinal)) }; c.finish() } catch { c.finish(throwing: error) } } }
    }
    if await AssetInventory.status(forModules: [module]) != .installed, let req = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
        FileHandle.standardError.write("installing on-device model assets...\n".data(using: .utf8)!)
        try await req.downloadAndInstall()
    }
    let fmt = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module])!
    let analyzer = SpeechAnalyzer(modules: [module])
    try await analyzer.prepareToAnalyze(in: fmt)
    let (input, cont) = AsyncStream<AnalyzerInput>.makeStream()
    try await analyzer.start(inputSequence: input)
    let log = Log()
    let collector = Task { () -> (String, ContinuousClock.Instant) in
        var finals = "", lastFinal = clock.now
        for try await (text, isFinal) in results {
            if isFinal { finals += text; lastFinal = clock.now; log.add(finals) } else { log.add(finals + text) }
        }
        return (finals, lastFinal)
    }
    let speech = readWav(file)
    let eos = await stream(speech, tailMs: tail) { cont.yield(AnalyzerInput(buffer: pcm($0, to: fmt))) }
    cont.finish()
    try await analyzer.finalizeAndFinishThroughEndOfInput()
    let (text, tFinal) = try await collector.value
    let t = text.trimmingCharacters(in: .whitespaces)
    emit(file, engine, tail, t, log.textReady(t, after: eos), ms(tFinal - eos), true)
}

func runSF(_ file: String, _ tail: Int) async throws {
    let rec = SFSpeechRecognizer(locale: Locale(identifier: "en-US"))!
    guard rec.supportsOnDeviceRecognition else { fatalError("on-device recognition not supported") }
    let req = SFSpeechAudioBufferRecognitionRequest()
    req.requiresOnDeviceRecognition = true
    req.shouldReportPartialResults = true
    let log = Log()
    let done: AsyncStream<(String, ContinuousClock.Instant)> = AsyncStream { c in
        rec.recognitionTask(with: req) { r, err in
            if let r { log.add(r.bestTranscription.formattedString); if r.isFinal { c.yield((r.bestTranscription.formattedString, clock.now)); c.finish() } }
            if let err { FileHandle.standardError.write("sf error: \(err)\n".data(using: .utf8)!); c.yield(("", clock.now)); c.finish() }
        }
    }
    let speech = readWav(file)
    let eos = await stream(speech, tailMs: tail) { req.append(pcm($0, to: src)) }
    req.endAudio()
    var it = done.makeAsyncIterator()
    let (text, tFinal) = await it.next()!
    emit(file, "sf", tail, text, log.textReady(text, after: eos), ms(tFinal - eos), req.requiresOnDeviceRecognition)
}

let a = CommandLine.arguments
guard a.count >= 5 else { print("usage: stt_stream <analyzer|dictation|sf> <tail_ms> <runs> <file.wav>..."); exit(2) }
let engine = a[1], tail = Int(a[2])!, runs = Int(a[3])!, files = Array(a[4...])

if engine == "sf" {
    let sem = DispatchSemaphore(value: 0)
    SFSpeechRecognizer.requestAuthorization { st in
        FileHandle.standardError.write("speech authorization: \(st.rawValue)\n".data(using: .utf8)!); sem.signal() }
    sem.wait()
}

let main = Task {
    do {
        // warm-up run, not reported
        if engine == "sf" { try await runSF(files[0], 300) } else { try await runAnalyzer(engine, files[0], 300) }
        FileHandle.standardError.write("warm-up done\n".data(using: .utf8)!)
        reporting = true
        for _ in 0..<runs { for f in files {
            if engine == "sf" { try await runSF(f, tail) } else { try await runAnalyzer(engine, f, tail) }
        } }
    } catch { FileHandle.standardError.write("error: \(error)\n".data(using: .utf8)!); exit(1) }
    exit(0)
}
RunLoop.main.run()
