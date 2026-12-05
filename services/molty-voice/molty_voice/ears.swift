// The laptop engine's ears (molty_voice/laptop.py): on-device streaming speech to text on macOS 26,
// Apple's SpeechAnalyzer + SpeechTranscriber, offline once its model is installed. Built on demand by laptop.py.
//   ears [locale]     (default en-US)
// stdin, one JSON object a line, any number of listens at once:
//   {"t":"start","id"}  {"t":"audio","id","pcm":"<base64 PCM16 LE, mono, 16 kHz>"}  {"t":"end","id"}  {"t":"cancel","id"}
// stdout, one JSON object a line:
//   {"t":"ready"} once the model is installed and the format known
//   {"t":"partial","id","text"} the running transcript (final words plus the volatile rest), when it changes
//   {"t":"final","id","text"} after "end": everything heard   |   {"t":"error","id"?,"error"}
import AVFoundation
import Foundation
import Speech

let outLock = NSLock()
func send(_ o: [String: Any]) {
    guard let d = try? JSONSerialization.data(withJSONObject: o) else { return }
    outLock.lock()
    FileHandle.standardOutput.write(d + Data([10]))
    outLock.unlock()
}

let locale = Locale(identifier: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "en-US")
let src = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: false)!

func transcriber() -> SpeechTranscriber {
    SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults, .fastResults], attributeOptions: [])
}

final class Listen: @unchecked Sendable {
    let id: String
    let fmt: AVAudioFormat
    let conv: AVAudioConverter?
    let (input, cont) = AsyncStream<AnalyzerInput>.makeStream()
    var setup: Task<SpeechAnalyzer, Error>!
    var collector: Task<String, Error>!

    init(_ id: String, _ fmt: AVAudioFormat) {
        self.id = id
        self.fmt = fmt
        conv = fmt == src ? nil : AVAudioConverter(from: src, to: fmt)
        let m = transcriber()
        let input = self.input
        collector = Task {
            var finals = "", last = ""
            for try await r in m.results {
                let t = String(r.text.characters)
                if r.isFinal { finals += t }
                let now = (r.isFinal ? finals : finals + t).trimmingCharacters(in: .whitespaces)
                if now != last { last = now; send(["t": "partial", "id": id, "text": now]) }
            }
            return finals.trimmingCharacters(in: .whitespaces)
        }
        setup = Task {
            let a = SpeechAnalyzer(modules: [m])
            try await a.prepareToAnalyze(in: fmt)
            try await a.start(inputSequence: input)
            return a
        }
    }

    func audio(_ pcm: Data) {
        let n = pcm.count / 2
        guard n > 0, let b = AVAudioPCMBuffer(pcmFormat: src, frameCapacity: AVAudioFrameCount(n)) else { return }
        b.frameLength = AVAudioFrameCount(n)
        pcm.withUnsafeBytes { b.int16ChannelData![0].update(from: $0.bindMemory(to: Int16.self).baseAddress!, count: n) }
        guard let conv else { cont.yield(AnalyzerInput(buffer: b)); return }
        let cap = AVAudioFrameCount(Double(n) * fmt.sampleRate / 16000) + 32
        guard let o = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: cap) else { return }
        var fed = false
        var err: NSError?
        conv.convert(to: o, error: &err) { _, status in
            if fed { status.pointee = .noDataNow; return nil }
            fed = true
            status.pointee = .haveData
            return b
        }
        if o.frameLength > 0 { cont.yield(AnalyzerInput(buffer: o)) }
    }

    func end() async {
        cont.finish()
        do {
            let a = try await setup.value
            try await a.finalizeAndFinishThroughEndOfInput()
            send(["t": "final", "id": id, "text": try await collector.value])
        } catch {
            send(["t": "error", "id": id, "error": "\(error)"])
        }
    }

    func cancel() async {
        cont.finish()
        collector.cancel()
        if let a = try? await setup.value { await a.cancelAndFinishNow() }
    }
}

func main() async throws {
    let probe = transcriber()
    if await AssetInventory.status(forModules: [probe]) != .installed,
       let req = try await AssetInventory.assetInstallationRequest(supporting: [probe]) {
        FileHandle.standardError.write("installing the on-device speech model (once)...\n".data(using: .utf8)!)
        try await req.downloadAndInstall()
    }
    guard let fmt = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [probe]) else {
        send(["t": "error", "error": "no audio format for \(locale.identifier)"])
        exit(1)
    }
    let (lines, feed) = AsyncStream<String>.makeStream()
    Thread.detachNewThread {
        while let l = readLine() { feed.yield(l) }
        feed.finish()
    }
    send(["t": "ready"])
    var listens: [String: Listen] = [:]
    for await line in lines {
        guard let o = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any],
              let t = o["t"] as? String, let id = o["id"] as? String else { continue }
        switch t {
        case "start":
            if listens[id] == nil { listens[id] = Listen(id, fmt) }
        case "audio":
            if let l = listens[id], let s = o["pcm"] as? String, let d = Data(base64Encoded: s) { l.audio(d) }
        case "end":
            if let l = listens.removeValue(forKey: id) { Task { await l.end() } }
        case "cancel":
            if let l = listens.removeValue(forKey: id) { Task { await l.cancel() } }
        default:
            break
        }
    }
    exit(0)  // stdin closed: the box is gone
}

Task {
    do { try await main() } catch {
        send(["t": "error", "error": "\(error)"])
        exit(1)
    }
}
RunLoop.main.run()
