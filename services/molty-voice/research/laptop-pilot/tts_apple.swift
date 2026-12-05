// Item 2a: Apple's on-device speech synthesizer (the engine behind `say`), time to first audio.
//   tts_apple <voice identifier> <runs> "<line>" <sample.wav>
// One JSON line per run (after one unreported warm-up): first_ms = write() call to the first non-empty
// audio buffer, total_ms = to the end, audio_s = seconds of speech rendered. Saves the last run as a WAV.
import AVFoundation
import Foundation

let a = CommandLine.arguments
let synth = AVSpeechSynthesizer()
guard let voice = AVSpeechSynthesisVoice(identifier: a[1]) else { print("no voice \(a[1])"); exit(2) }
let runs = Int(a[2])!, line = a[3]
var last: [AVAudioPCMBuffer] = []

func once() -> (Double, Double, Double) {
    let u = AVSpeechUtterance(string: line)
    u.voice = voice
    var first = -1.0, done = false, frames = 0, rate = 0.0
    var bufs: [AVAudioPCMBuffer] = []
    let t0 = Date()
    synth.write(u) { b in
        guard let p = b as? AVAudioPCMBuffer, p.frameLength > 0 else { done = true; return }
        if first < 0 { first = Date().timeIntervalSince(t0) * 1000 }
        frames += Int(p.frameLength); rate = p.format.sampleRate; bufs.append(p)
    }
    while !done { RunLoop.current.run(until: Date().addingTimeInterval(0.0005)) }
    last = bufs
    return (first, Date().timeIntervalSince(t0) * 1000, Double(frames) / rate)
}

_ = once()
for _ in 0..<runs {
    let (f, t, s) = once()
    print("{\"engine\":\"apple\",\"voice\":\"\(voice.name)\",\"first_ms\":\(f),\"total_ms\":\(t),\"audio_s\":\(s)}")
}
if let fmt = last.first?.format {
    let out = try! AVAudioFile(forWriting: URL(fileURLWithPath: a[4]), settings: fmt.settings, commonFormat: fmt.commonFormat, interleaved: fmt.isInterleaved)
    for b in last { try! out.write(from: b) }
}
