import Foundation
import LiveKitWebRTC

// MARK: - The microphone, for captions
//
// In the app, a call's sound runs natively (NativeCall.swift), with the phone's call system in
// charge of it like any phone call. Captions still need the person's own words: this file takes
// them from the same microphone the call uses, after the phone's echo cancellation (so the other
// person's voice from the loudspeaker isn't captioned as ours), and does what the web app does in
// lib/audio.ts, public/pcm-worklet.js, lib/vad.ts and lib/outbox.ts:
//  - 16 kHz mono 16-bit chunks of 100 ms, each with its level in dBFS and zero-crossing rate;
//  - the voice gate: only speech of the person at this phone is sent (with a second of audio from
//    before it started, so a soft beginning is never cut), plus "speech" start/stop marks;
//  - soft sentences lifted towards the level speech recognition hears best;
//  - held on the phone while the connection is slow or gone, and sent in order when it's back.
// It runs whether or not the web app is on screen: a call answered on the lock screen, or carried
// on in another app, is still captioned.

/// One 100 ms chunk: 1600 samples of 16 kHz PCM16LE, its level and zero-crossing rate.
struct MicChunk {
    let pcm: [Int16]
    let db: Float
    let zcr: Float
}

/// The call's microphone after the phone's voice processing (WebRTC's capture post-processing).
/// Called on the audio thread: it only resamples and hands chunks on.
final class MicTap: NSObject, LKRTCAudioCustomProcessingDelegate {
    /** Where chunks go (set once by the engine; called on the main queue). */
    var onChunk: ((MicChunk) -> Void)?
    /** For the call's health report (numbers only): buffers seen, the rate they come at, the loudest raw sample. */
    private(set) var buffers = 0
    private(set) var rate = 0
    private(set) var rawPeak: Float = 0
    /** Samples come in 16-bit range as floats; if this build gives -1...1 instead, they're used as they are. */
    private var scale: Float = 1 / 32768
    private var ratio: Double = 3
    private var chunk = [Int16](repeating: 0, count: 1600)
    private var n = 0
    private var acc: Float = 0
    private var accN = 0
    private var t: Double = 0
    private var energy: Double = 0
    private var crossings = 0
    private var prev: Float = 0

    func audioProcessingInitialize(sampleRate sampleRateHz: Int, channels: Int) {
        rate = sampleRateHz
        ratio = max(1, Double(sampleRateHz) / 16000)
        n = 0
        acc = 0
        accN = 0
        t = 0
        energy = 0
        crossings = 0
    }

    func audioProcessingProcess(audioBuffer: LKRTCAudioBuffer) {
        guard audioBuffer.channels > 0 else { return }
        let frames = Int(audioBuffer.frames)
        guard frames > 0 else { return }
        let ch = audioBuffer.rawBuffer(forChannel: 0)
        // Buffers are always 10 ms: the rate follows from their size (whatever initialize said).
        let r = frames * 100
        if r != rate && r >= 8000 {
            rate = r
            ratio = max(1, Double(r) / 16000)
        }
        buffers += 1
        var peak: Float = 0
        for i in 0..<frames { peak = max(peak, abs(ch[i])) }
        rawPeak = max(rawPeak, peak)
        // A live microphone in 16-bit range goes well past 4 within a second or two.
        if buffers == 300 && rawPeak > 0 && rawPeak <= 4 { scale = 1 }
        for i in 0..<frames {
            // WebRTC keeps samples in 16-bit range as floats.
            acc += ch[i] * scale
            accN += 1
            t += 1
            if t >= ratio {
                t -= ratio
                var s = acc / Float(accN)
                acc = 0
                accN = 0
                if s > 1 { s = 1 } else if s < -1 { s = -1 }
                energy += Double(s * s)
                if (s >= 0) != (prev >= 0) { crossings += 1 }
                prev = s
                chunk[n] = Int16(s < 0 ? s * 32768 : s * 32767)
                n += 1
                if n == chunk.count {
                    let rms = (energy / Double(n)).squareRoot()
                    let db = rms > 0 ? Float(20 * log10(rms)) : -120
                    let out = MicChunk(pcm: chunk, db: db, zcr: Float(crossings) / Float(n))
                    n = 0
                    energy = 0
                    crossings = 0
                    DispatchQueue.main.async { [weak self] in self?.onChunk?(out) }
                }
            }
        }
    }

    func audioProcessingRelease() {}
}

/// The sound we play from the others (before it reaches the loudspeaker): is someone talking? So
/// their voice leaking back into our microphone doesn't open the voice gate.
final class RenderTap: NSObject, LKRTCAudioCustomProcessingDelegate {
    private let lock = NSLock()
    private var peak: Float = -120
    private(set) var buffers = 0

    func audioProcessingInitialize(sampleRate sampleRateHz: Int, channels: Int) {}

    func audioProcessingProcess(audioBuffer: LKRTCAudioBuffer) {
        guard audioBuffer.channels > 0 else { return }
        let frames = Int(audioBuffer.frames)
        guard frames > 0 else { return }
        let ch = audioBuffer.rawBuffer(forChannel: 0)
        buffers += 1
        var e: Float = 0
        for i in 0..<frames {
            let s = ch[i] / 32768
            e += s * s
        }
        let db = 10 * log10(e / Float(frames) + 1e-12)
        lock.lock()
        if db > peak { peak = db }
        lock.unlock()
    }

    func audioProcessingRelease() {}

    /** The loudest 10 ms of what was played since the last look (dBFS). */
    func take() -> Float {
        lock.lock()
        let p = peak
        peak = -120
        lock.unlock()
        return p
    }
}

// MARK: - The voice gate (a line-by-line port of lib/vad.ts; keep the two the same)

enum VAD {
    static let minThresholdDb: Float = -52
    static let aboveFloorDb: Float = 12
    static let stayAboveFloorDb: Float = 6
    static let stayMinThresholdDb: Float = -58
    static let doubleTalkPenaltyDb: Float = 6
    static let resumeMs: Double = 1500
    static let replyWindowMs: Double = 2500
    static let whisperZcr: Float = 0.2
    static let whisperChunks = 4
    static let openOf3 = 2
    static let warmupChunks = 10
    static let silentDb: Float = -100
    static let warmupMinDb: Float = -85
    static let hangoverChunks = 7
    static let prerollChunks = 10
    static let focusMarginDb: Float = 18
    static let focusHistory = 80
    static let focusMinHistory = 15
}

enum GateEvent { case start, chunk, stop }

final class VoiceGate {
    var floor: Float = -60
    var speaking = false
    var focus = true
    private var recent: [Bool] = []
    private var halfs: [Bool] = []
    private var breathy = 0
    private var below = 0
    private var endedAt: Double = -Double.infinity
    private var remoteEndedAt: Double = -Double.infinity
    private var remoteWas = false
    private var near: [Float] = []
    private var heard = 0
    private var silent = 0

    func push(_ db: Float, _ zcr: Float, _ remoteTalking: Bool, _ now: Double) -> GateEvent? {
        if db <= VAD.silentDb {
            silent += 1
            if silent >= VAD.warmupChunks { heard = 0 }
        } else {
            silent = 0
            if heard < VAD.warmupChunks {
                if db > VAD.warmupMinDb {
                    floor = heard == 0 ? db : min(floor, db)
                    heard += 1
                }
            } else if db < floor {
                floor = floor * 0.7 + db * 0.3
            } else {
                floor = min(floor + 0.05, db)
            }
        }
        if remoteWas && !remoteTalking { remoteEndedAt = now }
        remoteWas = remoteTalking

        let penalty: Float = remoteTalking ? VAD.doubleTalkPenaltyDb : 0
        let start = max(VAD.minThresholdDb, floor + VAD.aboveFloorDb) + penalty
        let stay = max(VAD.stayMinThresholdDb, floor + VAD.stayAboveFloorDb)

        if !speaking {
            let nearOk = !focus || db >= nearLevel() - VAD.focusMarginDb
            let clear = db > start && nearOk
            let reply = remoteTalking ? db > stay + penalty : (now - remoteEndedAt < VAD.replyWindowMs && db > stay)
            breathy = zcr >= VAD.whisperZcr && db > stay ? breathy + 1 : 0
            let whisper = breathy >= VAD.whisperChunks
            let resumed = now - endedAt < VAD.resumeMs && db > stay
            let voiced = clear || reply || whisper || resumed
            let half = db > (start + stay) / 2 && nearOk
            recent.append(voiced)
            halfs.append(half)
            if recent.count > 3 { recent.removeFirst() }
            if halfs.count > 3 { halfs.removeFirst() }
            let n = recent.count
            let short = n >= 2 && ((recent[n - 1] && halfs[n - 2]) || (recent[n - 2] && halfs[n - 1]))
            if resumed || whisper || short || recent.filter({ $0 }).count >= VAD.openOf3 {
                speaking = true
                breathy = 0
                below = 0
                recent = []
                halfs = []
                return .start
            }
            return nil
        }

        if db > start {
            near.append(db)
            if near.count > VAD.focusHistory { near.removeFirst() }
        }
        below = db > stay ? 0 : below + 1
        if below >= VAD.hangoverChunks {
            speaking = false
            endedAt = now
            return .stop
        }
        return .chunk
    }

    func nearLevel() -> Float {
        if near.count < VAD.focusMinHistory { return -Float.infinity }
        let sorted = near.sorted()
        return sorted[Int(Float(sorted.count) * 0.7)]
    }
}

/// The level of the others' voices played here, with its own slowly moving noise floor.
final class RemoteLevel {
    private var floor: Float = -60
    func talking(_ db: Float) -> Bool {
        if db < floor { floor = floor * 0.7 + db * 0.3 } else { floor = min(floor + 0.05, db) }
        return db > -50 && db > floor + 10
    }
}

// MARK: - From microphone chunks to what the server hears

/// Gate, pre-roll and soft-voice lift (lib/audio.ts MicCapture.onLevel / send), on the main queue.
final class CaptionAudio {
    static let targetDb: Float = -24
    static let boostMaxDb: Float = 12

    let gate = VoiceGate()
    private let remote = RemoteLevel()
    private var preroll: [(pcm: [Int16], db: Float)] = []
    private var sentencePeak: Float = -120
    /** Off while muted: nothing of the microphone goes out. */
    var enabled = true
    /** A frame ready for the socket: byte 0 = level (dBFS + 120), then PCM16LE. */
    var onFrame: ((Data, Float) -> Void)?
    var onSpeech: ((Bool) -> Void)?
    /** When the microphone last gave sound (for "is my microphone working" checks). */
    private(set) var lastSoundAt: Date?
    private(set) var lastFrameAt: Date?
    /** For the call's health report (numbers only). */
    private(set) var chunks = 0
    private(set) var opens = 0
    private(set) var sent = 0
    private(set) var maxDb: Float = -120

    func push(_ c: MicChunk, remoteDb: Float) {
        lastFrameAt = Date()
        chunks += 1
        maxDb = max(maxDb, c.db)
        if c.db > -100 { lastSoundAt = lastFrameAt }
        let db: Float = enabled ? c.db : -120
        let pcm: [Int16] = enabled ? c.pcm : [Int16](repeating: 0, count: c.pcm.count)
        let now = Date().timeIntervalSince1970 * 1000
        let ev = gate.push(db, c.zcr, remote.talking(remoteDb), now)
        guard let ev = ev else {
            preroll.append((pcm, db))
            if preroll.count > VAD.prerollChunks { preroll.removeFirst() }
            return
        }
        if ev == .start {
            opens += 1
            sentencePeak = max(db, preroll.map { $0.db }.max() ?? -120)
            onSpeech?(true)
            for p in preroll { send(p.pcm, p.db) }
            preroll = []
        }
        sentencePeak = max(sentencePeak, db)
        send(pcm, db)
        if ev == .stop { onSpeech?(false) }
    }

    private func send(_ pcm: [Int16], _ db: Float) {
        let gainDb = min(CaptionAudio.boostMaxDb, max(0, CaptionAudio.targetDb - sentencePeak))
        var out = pcm
        if gainDb > 0.5 {
            let g = powf(10, gainDb / 20)
            for i in 0..<out.count { out[i] = Int16(max(-32768, min(32767, (Float(out[i]) * g).rounded()))) }
        }
        var frame = Data(capacity: out.count * 2 + 1)
        frame.append(UInt8(max(0, min(255, (db + 120).rounded()))))
        out.withUnsafeBufferPointer { buf in
            for s in buf {
                let v = UInt16(bitPattern: s.littleEndian)
                frame.append(UInt8(v & 0xff))
                frame.append(UInt8(v >> 8))
            }
        }
        sent += 1
        onFrame?(frame, db)
    }
}

/// Audio and "speech" marks waiting for a slow or dropped connection (lib/outbox.ts, simplified):
/// up to 45 s held, long pauses shortened, sent in order once the server has us again.
final class AudioOutbox {
    enum Item {
        case audio(Data)
        case text(String)
    }
    private static let maxFrames = 450
    private static let keepQuiet = 6
    private static let quietDb: Float = -55
    private var q: [Item] = []
    private var quiet = 0

    func audio(_ frame: Data, db: Float) {
        if db < AudioOutbox.quietDb {
            quiet += 1
            if !q.isEmpty && quiet > AudioOutbox.keepQuiet { return }
        } else {
            quiet = 0
        }
        q.append(.audio(frame))
        var frames = q.reduce(0) { n, x in if case .audio = x { return n + 1 } else { return n } }
        while frames > AudioOutbox.maxFrames, !q.isEmpty {
            if case .audio = q.removeFirst() { frames -= 1 }
        }
    }

    func mark(_ text: String) { q.append(.text(text)) }

    var isEmpty: Bool { q.isEmpty }

    /** Everything waiting, oldest first (the queue is emptied). */
    func drain() -> [Item] {
        let all = q
        q = []
        quiet = 0
        return all
    }

    func clear() {
        q = []
        quiet = 0
    }
}
