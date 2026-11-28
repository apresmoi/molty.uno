// A sentence rendered by macOS's speech synthesizer, with each word's position from the synthesizer itself:
// its willSpeakRange callbacks interleave with the rendered buffers (256 samples each), so the samples written
// when a word's callback comes are where that word starts. Truth for the word aligners (tools/sim align-bench) and the fake provider's voice (molty_voice/say.py).
//   say_marks "<text>" <voice name>@<language> <out.f32>  ->  {"rate": .., "marks": [[sample, char, length], ..]}
import AVFoundation
import Foundation

final class Marks: NSObject, AVSpeechSynthesizerDelegate {
    var marks: [String] = []
    var n = 0
    func speechSynthesizer(_ s: AVSpeechSynthesizer, willSpeakRangeOfSpeechString r: NSRange, utterance: AVSpeechUtterance) {
        marks.append("[\(n),\(r.location),\(r.length)]")
    }
}

let args = CommandLine.arguments
let m = Marks()
let synth = AVSpeechSynthesizer()
synth.delegate = m
let u = AVSpeechUtterance(string: args[1])
let want = args[2].split(separator: "@").map(String.init)
guard let voice = AVSpeechSynthesisVoice.speechVoices().first(where: { $0.name == want[0] && $0.language == want[1] }) else { exit(2) }
u.voice = voice
var done = false
var rate = 0.0
var samples: [Float] = []
synth.write(u, toBufferCallback: { buf in
    guard let pcm = buf as? AVAudioPCMBuffer, pcm.frameLength > 0 else { done = true; return }
    rate = pcm.format.sampleRate
    let k = Int(pcm.frameLength)
    if let f = pcm.floatChannelData {
        samples += Array(UnsafeBufferPointer(start: f[0], count: k))
    } else if let i = pcm.int16ChannelData {
        samples += Array(UnsafeBufferPointer(start: i[0], count: k)).map { Float($0) / 32768 }
    }
    m.n += k
})
let t0 = Date()
while !done && Date().timeIntervalSince(t0) < 30 { RunLoop.current.run(until: Date().addingTimeInterval(0.001)) }
try! samples.withUnsafeBufferPointer { Data(buffer: $0) }.write(to: URL(fileURLWithPath: args[3]))
print("{\"rate\": \(rate), \"marks\": [\(m.marks.joined(separator: ","))]}")
