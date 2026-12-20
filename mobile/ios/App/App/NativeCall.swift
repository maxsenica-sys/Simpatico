import UIKit
import AVFoundation
import CoreMedia
import Capacitor
import LiveKitWebRTC
import WebKit

// MARK: - Calls run natively in the iPhone app
//
// Why: inside a web view, a call's microphone and camera belong to the web view, and the phone's
// own call system (CallKit) can't be in charge of the sound: when it takes the sound for a call,
// iOS pauses the web view's microphone and camera (no sound sent, a frozen picture). So in the app
// the call itself (the connection to the server, one WebRTC connection per person, microphone,
// camera, loudspeaker) runs here, natively, like any phone call app, with CallKit in charge of the
// sound. That gives:
//  - answering on the lock screen with sound at once, the green call pill, the Phone app's
//    Recents, mute and end on the call screen, Bluetooth and car audio;
//  - a call that carries on in another app or with the screen locked (voice; the camera pauses);
//  - a call that carries on if the web view reloads or crashes (it reattaches).
// The web app keeps everything else: the screens, captions, messages, photos. It talks to this
// through `Capacitor.Plugins.SimpaticoRTC` (lib/nativeCall.ts), and sees every message the
// server sends (forwarded as they arrive, and replayed when it reattaches).
//
// The wire protocol is the web app's own (shared/protocol.ts), so a call between the app and a
// browser is an ordinary call for both. Video is drawn by native views placed exactly where the
// web page puts its video boxes (VideoViews below), under a see-through web view.
//
// Everything here runs on the main queue: the web view is in another process, so the app's main
// thread has little else to do, and one queue means no locking.

// MARK: Engine: one per app

final class CallEngine: NSObject {
    static let shared = CallEngine()

    let micTap = MicTap()
    let renderTap = RenderTap()
    private var apm: LKRTCDefaultAudioProcessingModule?
    private var _factory: LKRTCPeerConnectionFactory?

    /** The phone's call system has the sound active for a call right now. */
    private(set) var callKitAudio = false
    /** We activated the sound ourselves (no CallKit call: switched off, or not allowed here). */
    private(set) var manualAudio = false

    var factory: LKRTCPeerConnectionFactory {
        if let f = _factory { return f }
        CallEngine.configureAudioSession()
        let apm = LKRTCDefaultAudioProcessingModule(config: nil, capturePostProcessingDelegate: micTap, renderPreProcessingDelegate: renderTap)
        // Set again through the properties too (the way the WebRTC library's own SDK does it).
        apm.capturePostProcessingDelegate = micTap
        apm.renderPreProcessingDelegate = renderTap
        self.apm = apm
        let f = LKRTCPeerConnectionFactory(audioDeviceModuleType: .platformDefault, bypassVoiceProcessing: false, encoderFactory: LKRTCDefaultVideoEncoderFactory(), decoderFactory: LKRTCDefaultVideoDecoderFactory(), audioProcessingModule: apm)
        _factory = f
        return f
    }

    /** The settings the call's sound uses: play and record, video-chat mode (loudspeaker), Bluetooth. */
    static func configureAudioSession() {
        let c = LKRTCAudioSessionConfiguration.webRTC()
        c.category = AVAudioSession.Category.playAndRecord.rawValue
        c.mode = AVAudioSession.Mode.videoChat.rawValue
        c.categoryOptions = [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP]
        LKRTCAudioSessionConfiguration.setWebRTC(c)
        let s = LKRTCAudioSession.sharedInstance()
        // CallKit (or the fallback below) says when the sound may start, never WebRTC itself.
        s.useManualAudio = true
        s.isAudioEnabled = false
    }

    /** CallKit activated the sound for a call (PhoneCalls.swift). */
    func callKitActivated(_ session: AVAudioSession) {
        _ = factory
        callKitAudio = true
        manualAudio = false
        let s = LKRTCAudioSession.sharedInstance()
        s.audioSessionDidActivate(session)
        s.isAudioEnabled = true
        CallSession.current?.audioReady()
    }

    func callKitDeactivated(_ session: AVAudioSession) {
        callKitAudio = false
        let s = LKRTCAudioSession.sharedInstance()
        s.audioSessionDidDeactivate(session)
        s.isAudioEnabled = false
        CallSession.current?.audioLost()
    }

    /** Sound for a call without CallKit. True if the sound is on. */
    @discardableResult
    func activateManually() -> Bool {
        if callKitAudio { return true }
        _ = factory
        let s = LKRTCAudioSession.sharedInstance()
        s.lockForConfiguration()
        defer { s.unlockForConfiguration() }
        do {
            try s.setConfiguration(LKRTCAudioSessionConfiguration.webRTC(), active: true)
        } catch {
            return false
        }
        s.isAudioEnabled = true
        manualAudio = true
        return true
    }

    /** The call is over: stop the sound (CallKit deactivates its own). */
    func releaseAudio() {
        let s = LKRTCAudioSession.sharedInstance()
        s.isAudioEnabled = false
        if manualAudio && !callKitAudio {
            s.lockForConfiguration()
            try? s.setActive(false)
            s.unlockForConfiguration()
        }
        manualAudio = false
    }

    /** Video codecs in our order: H.264 first (the phone's video chip), the rest after. */
    func preferH264(_ t: LKRTCRtpTransceiver) {
        let caps = factory.rtpSenderCapabilities(forKind: "video").codecs
        let h264 = caps.filter { $0.name.uppercased() == "H264" }
        guard !h264.isEmpty else { return }
        let rank: (LKRTCRtpCodecCapability) -> Int = { c in
            let fmtp = c.parameters
            return (fmtp["packetization-mode"] == "1" ? 2 : 0) + ((fmtp["profile-level-id"] ?? "").lowercased().hasPrefix("42e0") ? 1 : 0)
        }
        let sorted = h264.sorted { rank($0) > rank($1) }
        let rest = caps.filter { $0.name.uppercased() != "H264" }
        t.codecPreferences = sorted + rest
    }
}

// MARK: The camera

final class LocalCamera: NSObject {
    let source: LKRTCVideoSource
    let capturer: LKRTCCameraVideoCapturer
    let track: LKRTCVideoTrack
    private(set) var facing: AVCaptureDevice.Position = .front
    private(set) var running = false
    /** iOS paused the camera (another app, the screen locked, a call on another app). */
    private(set) var interrupted = false
    var onChange: (() -> Void)?
    private var observers: [NSObjectProtocol] = []

    /** The window turned or was resized (posted by SceneDelegate): the pictures follow the screen's way up. */
    static let screenChanged = Notification.Name("SimpaticoScreenChanged")
    /** LiveKit's capturer: reads the screen's way up again (it does so itself only when the device turns). */
    private static let readOrientation = NSSelectorFromString("deviceOrientationDidChange:")

    init(factory: LKRTCPeerConnectionFactory) {
        source = factory.videoSource()
        capturer = LKRTCCameraVideoCapturer(delegate: source)
        track = factory.videoTrack(with: source, trackId: "v-\(UUID().uuidString.prefix(8))")
        super.init()
        let nc = NotificationCenter.default
        let session = capturer.captureSession
        // iPad: keep the camera on in Split View, Slide Over and Stage Manager. Without this iOS pauses
        // it whenever another app shares the screen (iPadOS 16 and later, on iPads that allow it;
        // elsewhere that pause is handled like any other below, and the camera comes back after it).
        if #available(iOS 16.0, *), session.isMultitaskingCameraAccessSupported, !session.isMultitaskingCameraAccessEnabled {
            session.beginConfiguration()
            session.isMultitaskingCameraAccessEnabled = true
            session.commitConfiguration()
        }
        // Which way up the pictures go (to the others, and in my own preview) follows the screen:
        // portrait, landscape, and upside down on iPad. The capturer reads the screen's orientation
        // when the device turns, which can be a moment before the window itself has turned; read it
        // again once the window has (or was resized), and when the app comes back to the front.
        observers.append(nc.addObserver(forName: LocalCamera.screenChanged, object: nil, queue: .main) { [weak self] _ in self?.followScreen() })
        observers.append(nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.followScreen() })
        observers.append(nc.addObserver(forName: .AVCaptureSessionWasInterrupted, object: session, queue: .main) { [weak self] _ in
            self?.interrupted = true
            self?.onChange?()
        })
        observers.append(nc.addObserver(forName: .AVCaptureSessionInterruptionEnded, object: session, queue: .main) { [weak self] _ in
            self?.interrupted = false
            self?.onChange?()
        })
        observers.append(nc.addObserver(forName: .AVCaptureSessionRuntimeError, object: session, queue: .main) { [weak self] _ in
            self?.interrupted = true
            self?.onChange?()
        })
    }

    deinit {
        for o in observers { NotificationCenter.default.removeObserver(o) }
    }

    var live: Bool { running && !interrupted }

    /** Main queue. A no-op if a later capturer no longer has this method. */
    private func followScreen() {
        guard running, capturer.responds(to: LocalCamera.readOrientation) else { return }
        _ = capturer.perform(LocalCamera.readOrientation, with: nil)
    }

    static var canSwitch: Bool {
        let devices = LKRTCCameraVideoCapturer.captureDevices()
        return devices.contains { $0.position == .front } && devices.contains { $0.position == .back }
    }

    /** Ask for the camera if needed, then start it. Done: "ok", "blocked" or "failed". */
    func start(facing: AVCaptureDevice.Position, done: @escaping (String) -> Void) {
        let go = { [weak self] in
            guard let self = self else { return done("failed") }
            let devices = LKRTCCameraVideoCapturer.captureDevices()
            guard let device = devices.first(where: { $0.position == facing }) ?? devices.first else { return done("failed") }
            let formats = LKRTCCameraVideoCapturer.supportedFormats(for: device)
            let target = 960 * 540
            let preferred = self.capturer.preferredOutputPixelFormat()
            let usable = formats.filter { f in f.videoSupportedFrameRateRanges.contains { $0.maxFrameRate >= 24 } }
            // The smallest format of at least 960x540, scaled down to that; only if the camera has none,
            // the nearest. (A camera without a 960x540 format, as some iPads' may be, would otherwise
            // get 640x480, sent cropped to 640x360. Where 960x540 exists, it is chosen as before.)
            let bigEnough = usable.filter { f in
                let d = CMVideoFormatDescriptionGetDimensions(f.formatDescription)
                return d.width >= 960 && d.height >= 540
            }
            let pick = (bigEnough.isEmpty ? usable : bigEnough).min { a, b in
                let da = CMVideoFormatDescriptionGetDimensions(a.formatDescription)
                let db = CMVideoFormatDescriptionGetDimensions(b.formatDescription)
                let sa = abs(Int(da.width) * Int(da.height) - target) + (CMFormatDescriptionGetMediaSubType(a.formatDescription) == preferred ? 0 : 1)
                let sb = abs(Int(db.width) * Int(db.height) - target) + (CMFormatDescriptionGetMediaSubType(b.formatDescription) == preferred ? 0 : 1)
                return sa < sb
            } ?? formats.first
            guard let format = pick else { return done("failed") }
            self.source.adaptOutputFormat(toWidth: 960, height: 540, fps: 24)
            self.capturer.startCapture(with: device, format: format, fps: 24) { error in
                DispatchQueue.main.async {
                    self.facing = device.position
                    self.running = error == nil
                    self.interrupted = false
                    self.onChange?()
                    done(error == nil ? "ok" : "failed")
                }
            }
        }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: go()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { ok in
                DispatchQueue.main.async { ok ? go() : done("blocked") }
            }
        default: done("blocked")
        }
    }

    func stop() {
        guard running else { return }
        running = false
        capturer.stopCapture()
        onChange?()
    }
}

// MARK: One call

final class CallSession: NSObject {
    /** The call in progress (one at a time). */
    static var current: CallSession?

    private static let connectTimeout: TimeInterval = 20
    private static let reconnectFor: TimeInterval = 120
    private static let retryEvery: TimeInterval = 8
    private static let disconnectGrace: TimeInterval = 4
    private static let badReportsToAct = 3
    private static let allVideoUpTo = 4

    final class Link: NSObject {
        let id: String
        var pc: LKRTCPeerConnection?
        var session = ""
        var offerer = false
        var pending: [LKRTCIceCandidate] = []
        var connectTimer: Timer?
        var disconnectTimer: Timer?
        var audio: LKRTCRtpTransceiver?
        var video: LKRTCRtpTransceiver?
        var remoteAudio: LKRTCAudioTrack?
        var remoteVideo: LKRTCVideoTrack?
        var dc: LKRTCDataChannel?
        /** Our offer or answer has gone out: our candidates may follow (before it, they'd be dropped there). */
        var described = false
        var localCands: [[String: Any]] = []
        var last: (frames: Double, audio: Double, lost: Double, received: Double, sent: Double)?
        var noVideoReports = 0
        var noAudioReports = 0
        var wasConnected = false
        var lostAt: Date?
        var connected = false
        var failed = false
        var videoOk = false
        var remoteCam: Bool?
        var partnerAudioOnly = false
        var away = false
        var bg = false
        var noMic = false
        /** The person, as the server describes them (PeerInfo). */
        var info: [String: Any] = [:]
        init(id: String) { self.id = id }
        var inRoom: Bool { info["inRoom"] as? Bool ?? false }
        var name: String { info["name"] as? String ?? "" }
    }

    let room: String
    let peerId: String
    private var join: [String: Any]
    private let origin: String
    private var photo: String?
    private var key: String?

    private(set) var muted = false
    private(set) var noMic = false
    private(set) var camOn = false
    private(set) var audioOnly = false
    private(set) var inRoom = false
    private(set) var startedAt: Date?
    private(set) var kind = "pair"
    private(set) var maxPeople = 2
    private(set) var selfId = ""
    private var stopped = false
    private var hidden = false
    private var lastSpeaker: String?
    private var iceServers: [LKRTCIceServer] = []
    private var relayOnly = false

    private var links: [String: Link] = [:]
    private var order: [String] = []
    private var audioTrack: LKRTCAudioTrack?
    private var camera: LocalCamera?
    private var cameraWanted = false
    private var cameraBusy = false

    private lazy var urlSession = URLSession(configuration: .default, delegate: self, delegateQueue: .main)
    private var socket: URLSessionWebSocketTask?
    private var joined: URLSessionWebSocketTask?
    private var inFlight = 0
    private var wsRetry = 0
    private var wsTimer: Timer?
    private var pingTimer: Timer?
    private var pongTimer: Timer?
    private var statusTimer: Timer?
    private var audioTimer: Timer?
    private(set) var reconnecting = false

    private let captions = CaptionAudio()
    private let outbox = AudioOutbox()
    private var healthTimer: Timer?
    private var healthReports = 0
    /** The engine's microphone and loudspeaker counts at the last check (they run on across calls). */
    private var lastTap = 0
    private var lastRender = 0
    private var flushedFrames = 0
    private var weakChecks = 0
    private var goodChecks = 0
    private var degraded = false
    private var lastHeal: Date?
    private var observers: [NSObjectProtocol] = []

    /** Server messages for the web app to replay when it (re)attaches: the call so far. */
    private var replay: [String] = []
    weak var plugin: SimpaticoRTCPlugin?

    init(room: String, peerId: String, join: [String: Any], origin: String, audioOnly: Bool, video: Bool, photo: String?, key: String?, voiceFocus: Bool) {
        self.room = room
        self.peerId = peerId
        self.join = join
        self.origin = origin
        self.audioOnly = audioOnly
        self.cameraWanted = video && !audioOnly
        self.photo = photo
        self.key = key
        self.inRoom = join["inRoom"] as? Bool ?? false
        super.init()
        captions.gate.focus = voiceFocus
    }

    // MARK: Starting and ending

    func start(relay: Bool) {
        relayOnly = relay
        let engine = CallEngine.shared
        let factory = engine.factory
        CallSession.current = self
        engine.micTap.onChunk = { [weak self] c in self?.micChunk(c) }
        lastTap = engine.micTap.buffers
        lastRender = engine.renderTap.buffers
        captions.onFrame = { [weak self] frame, db in self?.sendAudio(frame, db) }
        captions.onSpeech = { [weak self] on in
            guard let self = self else { return }
            self.mark(["t": "speech", "on": on])
            self.emit("speech", ["on": on])
        }
        // The microphone: the call's audio track (the phone's voice processing included).
        switch AVAudioSession.sharedInstance().recordPermission {
        case .granted:
            audioTrack = factory.audioTrack(withTrackId: "a-\(UUID().uuidString.prefix(8))")
        case .denied:
            noMic = true
            muted = true
        default:
            AVAudioSession.sharedInstance().requestRecordPermission { ok in
                DispatchQueue.main.async { [weak self] in
                    guard let self = self, !self.stopped else { return }
                    if ok { self.micAllowed() } else { self.noMic = true; self.muted = true; self.emitLocal() }
                }
            }
        }
        if cameraWanted { setCamera(true) }
        let nc = NotificationCenter.default
        observers.append(nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in self?.setHidden(true) })
        observers.append(nc.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in self?.setHidden(false) })
        observers.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt, AVAudioSession.InterruptionType(rawValue: raw) == .ended else { return }
            self?.audioLost()
        })
        hidden = UIApplication.shared.applicationState == .background
        connect()
        // Sound: CallKit activates it for a call it knows (PhoneCalls.swift). Without one (switched
        // off, not allowed here, or it didn't take the call), turn it on ourselves.
        // Phone app calls switched off: no call system will take the sound, so turn it on now.
        audioTimer = Timer.scheduledTimer(withTimeInterval: PhoneCalls.shared.isOn ? 3 : 0.2, repeats: false) { [weak self] _ in self?.ensureAudio(final: false) }
    }

    private func micAllowed() {
        guard audioTrack == nil else { return }
        audioTrack = CallEngine.shared.factory.audioTrack(withTrackId: "a-\(UUID().uuidString.prefix(8))")
        noMic = false
        muted = false
        audioTrack?.isEnabled = true
        for l in links.values { l.audio?.sender.track = audioTrack }
        emitLocal()
        sendAllStatus()
    }

    /** CallKit has the sound on now. */
    func audioReady() {
        audioTimer?.invalidate()
        audioTimer = nil
    }

    /** The sound went away mid-call (an interruption, or CallKit let go of it): get it back. */
    func audioLost() {
        guard !stopped else { return }
        audioTimer?.invalidate()
        audioTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: false) { [weak self] _ in self?.ensureAudio(final: true) }
    }

    private func ensureAudio(final: Bool) {
        guard !stopped else { return }
        let engine = CallEngine.shared
        if engine.callKitAudio { return }
        // CallKit is still setting up a call it knows: give it a little longer once.
        if PhoneCalls.shared.hasCall && !final {
            audioTimer = Timer.scheduledTimer(withTimeInterval: 3, repeats: false) { [weak self] _ in self?.ensureAudio(final: true) }
            return
        }
        let ok = engine.activateManually()
        log("native_audio_manual", ["ok": ok])
    }

    /** I hung up (or the call is over here for another reason): tell the server, stop everything. */
    func leave(reason: String = "local") {
        guard !stopped else { return }
        send(["t": "leave"])
        let body = ["room": room, "peerId": peerId]
        CallsRequest.post("/api/leave", body)
        shutdown()
        emit("ended", ["reason": reason])
        PhoneCalls.shared.end(id: room, reason: reason == "local" ? "local" : "remote")
    }

    /**
     * No sound in this call here (the web app's check, lib/soundCheck.ts): the web app carries it on
     * in its own engine with the same seat. Stop without leaving, so nobody is told I left.
     */
    func handOver() {
        guard !stopped else { return }
        log("native_handover")
        shutdown()
        PhoneCalls.shared.end(id: room, reason: "remote")
    }

    private func shutdown() {
        guard !stopped else { return }
        stopped = true
        for o in observers { NotificationCenter.default.removeObserver(o) }
        observers = []
        if !links.isEmpty || startedAt != nil { reportHealth(final: true) }
        healthTimer?.invalidate()
        healthTimer = nil
        for t in [wsTimer, pingTimer, pongTimer, statusTimer, audioTimer] { t?.invalidate() }
        wsTimer = nil
        pingTimer = nil
        pongTimer = nil
        statusTimer = nil
        audioTimer = nil
        for id in Array(links.keys) { closeLink(id) }
        camera?.stop()
        camera?.onChange = nil
        camera = nil
        audioTrack = nil
        CallEngine.shared.micTap.onChunk = nil
        socket?.cancel(with: .normalClosure, reason: nil)
        socket = nil
        joined = nil
        urlSession.finishTasksAndInvalidate()
        outbox.clear()
        CallEngine.shared.releaseAudio()
        VideoViews.shared.refresh()
        if CallSession.current === self { CallSession.current = nil }
    }

    // MARK: To the web app

    private func emit(_ event: String, _ data: [String: Any]) {
        var d = data
        d["room"] = room
        plugin?.notifyListeners(event, data: d)
    }

    func peerState(_ l: Link) -> [String: Any] {
        [
            "id": l.id,
            "info": l.info,
            "connected": l.connected,
            "failed": l.failed,
            "videoOk": l.videoOk,
            "remoteCam": l.remoteCam.map { $0 as Any } ?? NSNull(),
            "partnerAudioOnly": l.partnerAudioOnly,
            "away": l.away,
            "bg": l.bg,
            "noMic": l.noMic,
            "hasVideo": l.remoteVideo != nil,
            "hasAudio": l.remoteAudio != nil,
        ]
    }

    private func emitPeer(_ l: Link) {
        emit("peer", peerState(l))
    }

    func localState() -> [String: Any] {
        [
            "muted": muted,
            "noMic": noMic,
            "camOn": camOn,
            "camLive": camera?.live ?? false,
            "facing": camera?.facing == .back ? "environment" : "user",
            "audioOnly": audioOnly,
            "inRoom": inRoom,
            "canSwitchCamera": LocalCamera.canSwitch,
            "reconnecting": reconnecting,
        ]
    }

    private func emitLocal() {
        emit("local", localState())
        VideoViews.shared.refresh()
    }

    /** What the web app needs to show this call when it (re)attaches. */
    func snapshot() -> [String: Any] {
        [
            "room": room,
            "peerId": peerId,
            "selfId": selfId,
            "kind": kind,
            "max": maxPeople,
            "startedAt": startedAt.map { $0.timeIntervalSince1970 * 1000 as Any } ?? NSNull(),
            "joined": joined != nil,
            "local": localState(),
            "peers": order.compactMap { links[$0] }.map { peerState($0) },
            "messages": replay,
        ]
    }

    // MARK: From the web app

    /** A message for the server from the web app (typed words, a report, a setting). */
    func forward(_ text: String) {
        guard let data = text.data(using: .utf8), let msg = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let t = msg["t"] as? String else { return }
        // Only what the web app is meant to send; the call itself is run here.
        guard ["typed", "report", "set-caption-style", "log"].contains(t) else { return }
        if t == "set-caption-style", let style = msg["style"] as? String { join["captionStyle"] = style }
        send(msg)
    }

    func setMuted(_ on: Bool, fromPhone: Bool = false) {
        if !on && noMic {
            AVAudioSession.sharedInstance().requestRecordPermission { ok in
                DispatchQueue.main.async { [weak self] in
                    if ok { self?.micAllowed() } else { self?.emit("problem", ["problem": "mic-blocked", "on": true]) }
                }
            }
            return
        }
        muted = on
        audioTrack?.isEnabled = !on
        captions.enabled = !on
        if !fromPhone { PhoneCalls.shared.muted(id: room, muted: on) }
        emitLocal()
    }

    func setCamera(_ on: Bool) {
        if on {
            if audioOnly { audioOnly = false }
            cameraWanted = true
            startCamera()
        } else {
            cameraWanted = false
            camera?.stop()
            camOn = false
            emit("problem", ["problem": "camera-failed", "on": false])
            emit("problem", ["problem": "they-cant-see-you", "on": false])
            applyAllVideo()
            emitLocal()
            sendAllStatus()
        }
    }

    private func startCamera(facing: AVCaptureDevice.Position? = nil) {
        guard !stopped, !cameraBusy else { return }
        // Phones don't give the camera to an app in the background; coming back starts it.
        if UIApplication.shared.applicationState == .background { return }
        let cam: LocalCamera
        if let c = camera {
            cam = c
        } else {
            cam = VideoViews.shared.takePreview() ?? LocalCamera(factory: CallEngine.shared.factory)
            camera = cam
            cam.onChange = { [weak self] in self?.cameraChanged() }
        }
        let want = facing ?? cam.facing
        if cam.live && cam.facing == want {
            camOn = true
            applyAllVideo()
            emitLocal()
            sendAllStatus()
            return
        }
        cameraBusy = true
        if cam.running { cam.stop() }
        cam.start(facing: want) { [weak self] result in
            guard let self = self else { return }
            self.cameraBusy = false
            guard !self.stopped else { return cam.stop() }
            self.camOn = result == "ok" && self.cameraWanted
            if !self.cameraWanted { cam.stop() }
            if result == "blocked" { self.emit("problem", ["problem": "camera-blocked", "on": true]) }
            self.emit("problem", ["problem": "camera-failed", "on": result == "failed"])
            self.applyAllVideo()
            self.emitLocal()
            self.sendAllStatus()
        }
    }

    private func cameraChanged() {
        applyAllVideo()
        emitLocal()
        sendAllStatus()
    }

    func switchCamera() {
        guard camOn, let cam = camera else { return }
        startCamera(facing: cam.facing == .front ? .back : .front)
    }

    func setAudioOnly(_ on: Bool) {
        audioOnly = on
        emit("problem", ["problem": "weak-network", "on": false])
        setCamera(!on)
        if on { audioOnly = true }
        emitLocal()
        sendAllStatus()
    }

    func setInRoom(_ on: Bool) {
        inRoom = on
        join["inRoom"] = on
        send(["t": "set-in-room", "inRoom": on])
        applyAudible()
        emitLocal()
    }

    func setVoiceFocus(_ on: Bool) {
        captions.gate.focus = on
    }

    func retry() {
        for l in links.values where !l.connected {
            let id = l.id
            closeLink(id)
            let link = ensureLink(id)
            link.failed = false
            send(["t": "need-offer", "to": id])
            armConnectTimeout(link)
            emitPeer(link)
        }
    }

    func fixVideo() {
        lastHeal = nil
        heal(video: true, force: true)
    }

    /** People in the same room as me (both "in the room"): their voice isn't played here. */
    private func applyAudible() {
        for l in links.values { l.remoteAudio?.isEnabled = !(inRoom && l.inRoom) }
    }

    // MARK: App in the background

    private func setHidden(_ on: Bool) {
        guard hidden != on else { return }
        hidden = on
        log(on ? "away" : "back", ["micLive": audioTrack != nil && !muted])
        if on {
            // iOS pauses the camera; say "camera off" rather than show a frozen picture.
            applyAllVideo()
            sendAllStatus()
        } else {
            checkSocket()
            if cameraWanted && !(camera?.live ?? false) { startCamera() } else { applyAllVideo() }
            sendAllStatus()
        }
    }

    // MARK: The socket to the server

    private func connect() {
        guard !stopped else { return }
        var text = origin
        if text.hasPrefix("https://") { text = "wss://" + text.dropFirst(8) } else if text.hasPrefix("http://") { text = "ws://" + text.dropFirst(7) }
        guard let url = URL(string: text + "/ws") else { return }
        var req = URLRequest(url: url)
        req.setValue(origin, forHTTPHeaderField: "Origin")
        let task = urlSession.webSocketTask(with: req)
        task.maximumMessageSize = 4 * 1024 * 1024
        socket = task
        inFlight = 0
        task.resume()
        receive(task)
    }

    private func receive(_ task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            DispatchQueue.main.async {
                guard let self = self, task === self.socket else { return }
                switch result {
                case .success(.string(let text)):
                    self.onServer(text)
                    self.receive(task)
                case .success:
                    self.receive(task)
                case .failure:
                    // The server's close code, if it sent one: "replaced" (4000) may come this way
                    // before the delegate's close, and must not be taken for a dropped connection
                    // (which would reconnect and take the seat back from where it was opened).
                    self.socketClosed(task, code: task.closeCode == .invalid ? nil : task.closeCode.rawValue)
                }
            }
        }
    }

    private func socketOpened(_ task: URLSessionWebSocketTask) {
        guard task === socket, !stopped else { return }
        wsRetry = 0
        pingTimer?.invalidate()
        pingTimer = Timer.scheduledTimer(withTimeInterval: 20, repeats: true) { [weak self] _ in self?.checkSocket() }
        var msg = join
        msg["t"] = "join"
        msg["room"] = room
        msg["peerId"] = peerId
        msg["inRoom"] = inRoom
        // The server then tells the web app how this call's sound is doing (lib/soundCheck.ts).
        msg["engine"] = "native"
        send(msg, on: task)
    }

    private func socketClosed(_ task: URLSessionWebSocketTask, code: Int?) {
        guard task === socket else { return }
        socket = nil
        if joined === task { joined = nil }
        if stopped { return }
        if code == 4000 {
            // This call was opened again elsewhere (another tab or phone with the same seat).
            emit("socket", ["state": "replaced"])
            shutdown()
            PhoneCalls.shared.end(id: room, reason: "answeredElsewhere")
            return
        }
        if !reconnecting {
            reconnecting = true
            emitLocal()
        }
        let delay = min(5, 0.5 * pow(2, Double(wsRetry)))
        wsRetry += 1
        wsTimer?.invalidate()
        wsTimer = Timer.scheduledTimer(withTimeInterval: delay, repeats: false) { [weak self] _ in self?.connect() }
    }

    /** iOS can leave a dead socket looking open: ask for a pong, reconnect if none comes in 4 s. */
    private func checkSocket() {
        guard !stopped, let task = socket, pongTimer == nil else { return }
        send(["t": "ping"], on: task)
        pongTimer = Timer.scheduledTimer(withTimeInterval: 4, repeats: false) { [weak self] _ in
            guard let self = self else { return }
            self.pongTimer = nil
            guard self.socket === task, !self.stopped else { return }
            self.log("socket_dead")
            task.cancel(with: .goingAway, reason: nil)
            self.socket = nil
            if self.joined === task { self.joined = nil }
            self.reconnecting = true
            self.emitLocal()
            self.connect()
        }
    }

    private func send(_ msg: [String: Any], on task: URLSessionWebSocketTask? = nil) {
        guard let t = task ?? socket, let data = try? JSONSerialization.data(withJSONObject: msg), let text = String(data: data, encoding: .utf8) else { return }
        t.send(.string(text)) { _ in }
    }

    private func log(_ event: String, _ detail: [String: Any] = [:]) {
        send(["t": "log", "event": event, "detail": detail])
    }

    /** Caption audio: only while someone is there to read it; held while the connection is down. */
    private func sendAudio(_ frame: Data, _ db: Float) {
        guard !links.isEmpty else { return }
        outbox.audio(frame, db: db)
        flushOutbox()
    }

    private func mark(_ msg: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: msg), let text = String(data: data, encoding: .utf8) else { return }
        outbox.mark(text)
        flushOutbox()
    }

    private func flushOutbox() {
        guard let task = joined, task === socket, inFlight < 64_000 else { return }
        for item in outbox.drain() {
            switch item {
            case .audio(let d):
                flushedFrames += 1
                inFlight += d.count
                task.send(.data(d)) { [weak self] _ in DispatchQueue.main.async { self?.inFlight -= d.count } }
            case .text(let s):
                task.send(.string(s)) { _ in }
            }
        }
    }

    // MARK: Messages from the server

    private func onServer(_ text: String) {
        guard let data = text.data(using: .utf8), let msg = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let t = msg["t"] as? String else { return }
        switch t {
        case "pong":
            pongTimer?.invalidate()
            pongTimer = nil
            return
        case "joined":
            let first = joined == nil && healthTimer == nil
            joined = socket
            flushOutbox()
            if first {
                log("native_start", ["video": cameraWanted, "callkit": PhoneCalls.shared.hasCall, "phoneCalls": PhoneCalls.shared.isOn])
                // How the call's microphone, captions and camera are doing (numbers only, never sound or words).
                healthTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
                    guard let self = self else { return }
                    self.healthReports += 1
                    if self.healthReports <= 6 || self.healthReports % 12 == 0 { self.reportHealth(final: false) }
                }
            }
            selfId = msg["selfId"] as? String ?? ""
            kind = msg["kind"] as? String ?? "pair"
            maxPeople = msg["max"] as? Int ?? 2
            iceServers = (msg["iceServers"] as? [[String: Any]] ?? []).compactMap { s in
                let urls = (s["urls"] as? [String]) ?? ((s["urls"] as? String).map { [$0] } ?? [])
                guard !urls.isEmpty else { return nil }
                return LKRTCIceServer(urlStrings: urls, username: s["username"] as? String, credential: s["credential"] as? String)
            }
            let fresh = msg["fresh"] as? Bool ?? true
            if reconnecting {
                reconnecting = false
                emitLocal()
            }
            let peers = msg["peers"] as? [[String: Any]] ?? []
            let present = Set(peers.compactMap { $0["id"] as? String })
            for id in Array(links.keys) where !present.contains(id) { removePeer(id) }
            for info in peers {
                guard let id = info["id"] as? String else { continue }
                let link = upsert(info)
                if let pc = link.pc, [.connected, .connecting, .new].contains(pc.connectionState) { continue }
                if !fresh { send(["t": "need-offer", "to": id]) }
                armConnectTimeout(link)
            }
            if cameraWanted && !(camera?.live ?? false) { startCamera() }
        case "peer-joined":
            if let info = msg["peer"] as? [String: Any], let id = info["id"] as? String {
                let link = upsert(info)
                link.failed = false
                emitPeer(link)
                if msg["offer"] as? Bool == true { makeOffer(id) }
                applyAllVideo()
            }
        case "peer-left":
            if let id = msg["peerId"] as? String { peerLeft(id) }
        case "peer-info":
            if let info = msg["peer"] as? [String: Any] {
                let link = upsert(info)
                emitPeer(link)
                applyAudible()
            }
        case "signal":
            if let from = msg["from"] as? String, let d = msg["data"] as? [String: Any] { onSignal(from, d) }
            return // not for the web app (connection details only)
        case "speaking":
            if msg["on"] as? Bool == true, let peer = msg["peer"] as? String {
                lastSpeaker = peer
                applyAllVideo()
            }
        case "error":
            shutdown()
            // "moved": this seat went to the web app's engine (lib/soundCheck.ts): the call goes on there.
            PhoneCalls.shared.end(id: room, reason: msg["code"] as? String == "moved" ? "remote" : "failed")
        case "usage":
            if msg["state"] as? String == "stop" {
                shutdown()
                PhoneCalls.shared.end(id: room, reason: "remote")
            }
        default:
            break
        }
        // The call's words and events, for the web app now and when it comes back.
        if ["caption", "own", "pair", "media", "captions", "joined", "peer-joined", "peer-left", "peer-info", "ring", "error", "usage"].contains(t) {
            if t != "caption" || ["final", "refined"].contains(msg["stage"] as? String ?? "") {
                replay.append(text)
                if replay.count > 600 { replay.removeFirst(replay.count - 600) }
            }
        }
        emit("server", ["msg": text])
    }

    @discardableResult
    private func upsert(_ info: [String: Any]) -> Link {
        let id = info["id"] as? String ?? ""
        let link = ensureLink(id)
        link.info = info
        if !order.contains(id) { order.append(id) }
        return link
    }

    private func ensureLink(_ id: String) -> Link {
        if let l = links[id] { return l }
        let l = Link(id: id)
        links[id] = l
        if !order.contains(id) { order.append(id) }
        return l
    }

    private func peerLeft(_ id: String) {
        removePeer(id)
        // One to one, after we'd talked: the other person left for good, so the call is over here too.
        if kind == "pair" && links.isEmpty && startedAt != nil {
            send(["t": "leave"])
            shutdown()
            emit("ended", ["reason": "remote"])
            PhoneCalls.shared.end(id: room, reason: "remote")
        } else {
            applyAllVideo()
        }
    }

    private func removePeer(_ id: String) {
        closeLink(id)
        links[id] = nil
        order.removeAll { $0 == id }
        VideoViews.shared.refresh()
        if links.isEmpty {
            statusTimer?.invalidate()
            statusTimer = nil
        }
    }

    // MARK: WebRTC

    private func newPc(_ id: String, session: String, offerer: Bool) -> Link {
        let keep = links[id]?.info ?? [:]
        closeLink(id)
        let link = ensureLink(id)
        if link.info.isEmpty { link.info = keep }
        link.session = session
        link.offerer = offerer
        link.described = false
        link.localCands = []
        link.noVideoReports = 0
        link.noAudioReports = 0
        let config = LKRTCConfiguration()
        config.iceServers = iceServers
        config.iceTransportPolicy = relayOnly ? .relay : .all
        config.sdpSemantics = .unifiedPlan
        config.bundlePolicy = .maxBundle
        config.rtcpMuxPolicy = .require
        config.continualGatheringPolicy = .gatherContinually
        let constraints = LKRTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        guard let pc = CallEngine.shared.factory.peerConnection(with: config, constraints: constraints, delegate: self) else { return link }
        link.pc = pc
        // Only the offerer adds the audio slot. The answerer takes over the offered one after
        // setRemoteDescription (onSignal): a slot added here by the answerer is never matched to
        // the offer, so its microphone would never be sent (no sound either way).
        if offerer {
            let i = LKRTCRtpTransceiverInit()
            i.direction = .sendRecv
            i.streamIds = [peerId]
            if let a = audioTrack { link.audio = pc.addTransceiver(with: a, init: i) } else { link.audio = pc.addTransceiver(of: .audio, init: i) }
        }
        if offerer {
            // Always a two-way video slot, even with the camera off: it can be turned on later
            // without renegotiating.
            let i = LKRTCRtpTransceiverInit()
            i.direction = .sendRecv
            i.streamIds = [peerId]
            if let v = pc.addTransceiver(of: .video, init: i) {
                CallEngine.shared.preferH264(v)
                link.video = v
            }
        }
        openSideChannel(link, pc)
        link.connected = false
        link.failed = false
        link.videoOk = false
        emitPeer(link)
        armConnectTimeout(link)
        return link
    }

    /** Profile photos (and the key for our shared room) go phone to phone on this channel. */
    private func openSideChannel(_ link: Link, _ pc: LKRTCPeerConnection) {
        let c = LKRTCDataChannelConfiguration()
        c.isNegotiated = true
        c.channelId = 0
        c.isOrdered = true
        link.dc = pc.dataChannel(forLabel: "hello", configuration: c)
        link.dc?.delegate = self
    }

    private func sendHello(_ dc: LKRTCDataChannel) {
        guard dc.readyState == .open else { return }
        var msg: [String: Any] = ["t": "hello", "photo": photo ?? NSNull()]
        if let k = key, !k.isEmpty { msg["key"] = k }
        guard let data = try? JSONSerialization.data(withJSONObject: msg) else { return }
        dc.sendData(LKRTCDataBuffer(data: data, isBinary: false))
    }

    private func makeOffer(_ id: String, iceRestart: Bool = false) {
        let link: Link
        if iceRestart, let l = links[id], l.pc != nil, l.offerer { link = l } else { link = newPc(id, session: UUID().uuidString.lowercased(), offerer: true) }
        guard let pc = link.pc else { return }
        link.described = false
        if !iceRestart { applyVideoSender(link) }
        let constraints = LKRTCMediaConstraints(mandatoryConstraints: iceRestart ? ["IceRestart": "true"] : nil, optionalConstraints: nil)
        pc.offer(for: constraints) { [weak self] sdp, error in
            DispatchQueue.main.async {
                guard let self = self, let sdp = sdp, error == nil, link.pc === pc else {
                    if let e = error { self?.log("offer_failed", ["error": e.localizedDescription]) }
                    return
                }
                let tuned = LKRTCSessionDescription(type: .offer, sdp: CallSession.tuneOpus(sdp.sdp))
                pc.setLocalDescription(tuned) { error in
                    DispatchQueue.main.async {
                        guard error == nil, link.pc === pc else { return }
                        self.send(["t": "signal", "to": id, "data": ["kind": "offer", "session": link.session, "sdp": pc.localDescription?.sdp ?? tuned.sdp]])
                        self.described(link)
                    }
                }
            }
        }
    }

    private func onSignal(_ from: String, _ d: [String: Any]) {
        guard let kind = d["kind"] as? String else { return }
        let link = links[from]
        switch kind {
        case "offer":
            guard let session = d["session"] as? String, let sdp = d["sdp"] as? String else { return }
            let fresh = !(link?.pc != nil && session == link?.session)
            let l = fresh ? newPc(from, session: session, offerer: false) : link!
            guard let pc = l.pc else { return }
            l.described = false
            pc.setRemoteDescription(LKRTCSessionDescription(type: .offer, sdp: sdp)) { [weak self] error in
                DispatchQueue.main.async {
                    guard let self = self, l.pc === pc else { return }
                    if let e = error { return self.log("signal_failed", ["kind": "offer", "error": e.localizedDescription]) }
                    if fresh {
                        // Answerer: open our side of the offered audio and video slots.
                        if l.audio == nil, let a = pc.transceivers.first(where: { $0.mediaType == .audio }) {
                            a.setDirection(.sendRecv, error: nil)
                            a.sender.streamIds = [self.peerId]
                            if let track = self.audioTrack { a.sender.track = track }
                            l.audio = a
                        } else if let a = l.audio, a.sender.track == nil, let track = self.audioTrack {
                            a.sender.track = track
                        }
                        if let v = pc.transceivers.first(where: { $0.mediaType == .video }) {
                            v.setDirection(.sendRecv, error: nil)
                            v.sender.streamIds = [self.peerId]
                            CallEngine.shared.preferH264(v)
                            l.video = v
                            self.applyVideoSender(l)
                        }
                    }
                    self.flushCandidates(l)
                    pc.answer(for: LKRTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)) { sdp, error in
                        DispatchQueue.main.async {
                            guard let sdp = sdp, error == nil, l.pc === pc else { return }
                            let tuned = LKRTCSessionDescription(type: .answer, sdp: CallSession.tuneOpus(sdp.sdp))
                            pc.setLocalDescription(tuned) { error in
                                DispatchQueue.main.async {
                                    guard error == nil, l.pc === pc else { return }
                                    self.send(["t": "signal", "to": from, "data": ["kind": "answer", "session": l.session, "sdp": pc.localDescription?.sdp ?? tuned.sdp]])
                                    self.described(l)
                                }
                            }
                        }
                    }
                }
            }
        case "answer":
            guard let l = link, let pc = l.pc, let session = d["session"] as? String, session == l.session, pc.signalingState == .haveLocalOffer, let sdp = d["sdp"] as? String else { return }
            pc.setRemoteDescription(LKRTCSessionDescription(type: .answer, sdp: sdp)) { [weak self] _ in
                DispatchQueue.main.async { self?.flushCandidates(l) }
            }
        case "candidate":
            guard let l = link, let session = d["session"] as? String, session == l.session, let c = d["candidate"] as? [String: Any], let sdp = c["candidate"] as? String else { return }
            let cand = LKRTCIceCandidate(sdp: sdp, sdpMLineIndex: Int32(c["sdpMLineIndex"] as? Int ?? 0), sdpMid: c["sdpMid"] as? String)
            if let pc = l.pc, pc.remoteDescription != nil { pc.add(cand) { _ in } } else { l.pending.append(cand) }
        case "restart-request":
            if link?.offerer == true { makeOffer(from, iceRestart: true) }
        case "status":
            onPeerStatus(from, d)
        default:
            break
        }
    }

    /** Our description went out: now the candidates gathered meanwhile. */
    private func described(_ l: Link) {
        l.described = true
        let list = l.localCands
        l.localCands = []
        for c in list { send(["t": "signal", "to": l.id, "data": ["kind": "candidate", "session": l.session, "candidate": c]]) }
    }

    private func flushCandidates(_ l: Link) {
        let list = l.pending
        l.pending = []
        for c in list { l.pc?.add(c) { _ in } }
    }

    private func onPcState(_ l: Link, _ pc: LKRTCPeerConnection, _ state: LKRTCPeerConnectionState) {
        guard pc === l.pc else { return }
        switch state {
        case .connected:
            l.connectTimer?.invalidate()
            l.disconnectTimer?.invalidate()
            if let lost = l.lostAt { log("reconnected", ["downMs": Int(Date().timeIntervalSince(lost) * 1000)]) }
            l.lostAt = nil
            l.wasConnected = true
            l.connected = true
            l.failed = false
            if startedAt == nil { startedAt = Date() }
            emitPeer(l)
            sendStatus(l)
            prioritiseAudio(pc)
            // The answerer's video settings could only be set once negotiated (applyEncoding needs encodings).
            applyVideoSender(l)
            startStatusLoop()
            logPath(l)
            PhoneCalls.shared.connected(id: room, name: l.name.isEmpty ? nil : l.name, handle: nil)
        case .disconnected:
            if l.wasConnected && l.lostAt == nil { l.lostAt = Date() }
            l.disconnectTimer?.invalidate()
            l.disconnectTimer = Timer.scheduledTimer(withTimeInterval: CallSession.disconnectGrace, repeats: false) { [weak self] _ in
                guard let self = self, l.pc === pc, pc.connectionState != .connected else { return }
                self.restartIce(l)
            }
        case .failed:
            if l.wasConnected && l.lostAt == nil { l.lostAt = Date() }
            log("ice_failed", ["offerer": l.offerer, "servers": iceServers.count])
            restartIce(l)
        default:
            break
        }
    }

    private func restartIce(_ l: Link) {
        if l.pc?.connectionState != .connected {
            if l.connected {
                l.connected = false
                emitPeer(l)
            }
            armConnectTimeout(l)
        }
        if l.offerer { makeOffer(l.id, iceRestart: true) } else { send(["t": "signal", "to": l.id, "data": ["kind": "restart-request"]]) }
    }

    private func armConnectTimeout(_ l: Link) {
        l.connectTimer?.invalidate()
        l.connectTimer = Timer.scheduledTimer(withTimeInterval: l.wasConnected ? CallSession.retryEvery : CallSession.connectTimeout, repeats: false) { [weak self] _ in
            guard let self = self, self.links[l.id] === l, !l.connected else { return }
            if l.wasConnected, let lost = l.lostAt, Date().timeIntervalSince(lost) < CallSession.reconnectFor {
                self.restartIce(l)
                return
            }
            self.log(l.wasConnected ? "gave_up" : "connect_timeout", ["relay": self.iceServers.count > 1])
            l.failed = true
            self.emitPeer(l)
        }
    }

    private func closeLink(_ id: String) {
        guard let l = links[id] else { return }
        l.connectTimer?.invalidate()
        l.disconnectTimer?.invalidate()
        l.connectTimer = nil
        l.disconnectTimer = nil
        l.pending = []
        l.dc?.delegate = nil
        l.dc?.close()
        l.dc = nil
        l.pc?.delegate = nil
        l.pc?.close()
        l.pc = nil
        l.audio = nil
        l.video = nil
        l.remoteAudio = nil
        l.remoteVideo = nil
        l.connected = false
        l.videoOk = false
        l.last = nil
        VideoViews.shared.refresh()
    }

    /** Voice matters more than picture: when the connection is short, video gives way first. */
    private func prioritiseAudio(_ pc: LKRTCPeerConnection) {
        for s in pc.senders where s.track?.kind == "audio" {
            let p = s.parameters
            for e in p.encodings {
                e.networkPriority = .high
                e.bitratePriority = 4
            }
            s.parameters = p
        }
    }

    // MARK: Video sending

    private func mayShowVideo() -> Bool {
        kind == "pair" || links.count < CallSession.allVideoUpTo || lastSpeaker == selfId
    }

    private func sendingVideo(_ l: Link) -> Bool {
        camOn && !hidden && !l.partnerAudioOnly && mayShowVideo()
    }

    private func applyVideoSender(_ l: Link) {
        guard let v = l.video else { return }
        let track: LKRTCVideoTrack? = sendingVideo(l) && (camera?.live ?? false) ? camera?.track : nil
        if v.sender.track !== track { v.sender.track = track }
        applyEncoding(v.sender)
    }

    private func applyAllVideo() {
        for l in links.values { applyVideoSender(l) }
    }

    private func applyEncoding(_ sender: LKRTCRtpSender) {
        let p = sender.parameters
        guard !p.encodings.isEmpty else { return }
        for e in p.encodings {
            e.maxBitrateBps = NSNumber(value: degraded ? 250_000 : 900_000)
            e.scaleResolutionDownBy = NSNumber(value: degraded ? 2.0 : 1.0)
            e.maxFramerate = NSNumber(value: 24)
        }
        sender.parameters = p
    }

    // MARK: Health checks (every 2 s): what arrives, tell them, watch for a weak connection

    private func startStatusLoop() {
        guard statusTimer == nil else { return }
        weakChecks = 0
        goodChecks = 0
        statusTimer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in self?.checkHealth() }
    }

    private func sendStatus(_ l: Link, recvVideo: Bool? = nil, recvAudio: Bool? = nil) {
        guard l.pc != nil else { return }
        var d: [String: Any] = [
            "kind": "status",
            "cam": sendingVideo(l) && (camera?.live ?? false),
            "wantVideo": !audioOnly,
            "recvVideo": recvVideo.map { $0 as Any } ?? (l.videoOk ? true as Any : NSNull()),
            "recvAudio": recvAudio.map { $0 as Any } ?? NSNull(),
            // In another app the microphone stays on (the phone's call system keeps it): voice only.
            "away": false,
        ]
        if hidden { d["bg"] = true }
        if noMic { d["noMic"] = true }
        send(["t": "signal", "to": l.id, "data": d])
    }

    private func sendAllStatus() {
        for l in links.values { sendStatus(l) }
    }

    private func checkHealth() {
        guard !stopped else { return }
        // Whether the call's audio runs at all: the microphone (after voice processing) and the
        // loudspeaker, counted in 10 ms buffers since the last check. Both still: no sound either way.
        let engine = CallEngine.shared
        let tap = engine.micTap.buffers, render = engine.renderTap.buffers
        emit("engine", ["tap": max(0, tap - lastTap), "render": max(0, render - lastRender), "enabled": LKRTCAudioSession.sharedInstance().isAudioEnabled])
        lastTap = tap
        lastRender = render
        for l in Array(links.values) {
            guard let pc = l.pc, pc.connectionState == .connected else { continue }
            pc.statistics { [weak self] report in
                DispatchQueue.main.async { self?.measured(l, pc, report) }
            }
        }
    }

    private func measured(_ l: Link, _ pc: LKRTCPeerConnection, _ report: LKRTCStatisticsReport) {
        guard !stopped, l.pc === pc else { return }
        var frames = 0.0, audio = 0.0, lost = 0.0, received = 0.0, sent = 0.0
        var rtt: Double?
        var out: Double?
        let num: (NSObject?) -> Double = { ($0 as? NSNumber)?.doubleValue ?? 0 }
        for s in report.statistics.values {
            let v = s.values
            let kind = v["kind"] as? String
            switch s.type {
            case "inbound-rtp":
                if kind == "video" { frames += num(v["framesDecoded"]) }
                if kind == "audio" { audio += num(v["packetsReceived"]) }
                lost += Swift.max(0, num(v["packetsLost"]))
                received += num(v["packetsReceived"])
            case "outbound-rtp":
                if kind == "video" { sent += num(v["framesSent"]) }
            case "candidate-pair":
                if (v["nominated"] as? NSNumber)?.boolValue == true, v["state"] as? String == "succeeded" {
                    if let r = v["currentRoundTripTime"] as? NSNumber { rtt = r.doubleValue * 1000 }
                    if let b = v["availableOutgoingBitrate"] as? NSNumber { out = b.doubleValue }
                }
            default: break
            }
        }
        let prev = l.last
        l.last = (frames, audio, lost, received, sent)
        guard let p = prev else { return }
        let recvVideo = frames > p.frames
        let recvAudio = audio > p.audio
        if recvVideo != l.videoOk {
            l.videoOk = recvVideo
            emitPeer(l)
        }
        sendStatus(l, recvVideo: recvVideo, recvAudio: recvAudio)
        // My camera is meant to be going to them but nothing is sent: start it again.
        if sendingVideo(l), camera?.live == true, sent > 0, sent <= p.sent { heal(video: true, force: false) }
        let dRecv = received - p.received
        let dLost = lost - p.lost
        let loss = dRecv + dLost > 0 ? dLost / (dRecv + dLost) : 0
        let weak = loss > 0.08 || (rtt ?? 0) > 700 || (sendingVideo(l) && (out ?? .infinity) < 200_000)
        if weak {
            weakChecks += 1
            goodChecks = 0
        } else {
            goodChecks += 1
            if goodChecks >= 5 { weakChecks = 0 }
        }
        if weakChecks >= 2 && !degraded {
            degraded = true
            applyAllVideo()
        }
        if goodChecks >= 8 && degraded {
            degraded = false
            applyAllVideo()
        }
        emit("weak", ["weak": weakChecks >= 4, "loss": Int(loss * 100), "rtt": rtt.map { Int($0) as Any } ?? NSNull()])
    }

    /** What one person says they are receiving from me. */
    private func onPeerStatus(_ from: String, _ s: [String: Any]) {
        guard let l = links[from] else { return }
        let wantVideo = s["wantVideo"] as? Bool ?? true
        var changed = false
        if l.partnerAudioOnly != !wantVideo {
            l.partnerAudioOnly = !wantVideo
            applyVideoSender(l)
            changed = true
        }
        let cam = s["cam"] as? Bool
        if cam != l.remoteCam { l.remoteCam = cam; changed = true }
        let away = s["away"] as? Bool ?? false
        let bg = s["bg"] as? Bool ?? false
        let noMic = s["noMic"] as? Bool ?? false
        if away != l.away || bg != l.bg || noMic != l.noMic {
            l.away = away
            l.bg = bg
            l.noMic = noMic
            changed = true
        }
        if changed { emitPeer(l) }
        if away { return }
        l.noVideoReports = sendingVideo(l) && s["recvVideo"] as? Bool == false ? l.noVideoReports + 1 : 0
        l.noAudioReports = s["recvAudio"] as? Bool == false && !muted ? l.noAudioReports + 1 : 0
        let cantSee = links.values.contains { $0.noVideoReports >= CallSession.badReportsToAct }
        let cantHear = links.values.contains { $0.noAudioReports >= CallSession.badReportsToAct }
        emit("problem", ["problem": "they-cant-see-you", "on": cantSee])
        emit("problem", ["problem": "they-cant-hear-you", "on": cantHear])
        if l.noVideoReports >= CallSession.badReportsToAct { heal(video: true, force: false) }
        if l.noAudioReports >= CallSession.badReportsToAct { heal(video: false, force: false) }
    }

    /** Get media flowing again: a fresh camera, and if that wasn't enough, fresh network paths. */
    private func heal(video: Bool, force: Bool) {
        let now = Date()
        if !force, let last = lastHeal, now.timeIntervalSince(last) < 15 { return }
        let escalate = !force && lastHeal != nil && now.timeIntervalSince(lastHeal!) < 40
        lastHeal = now
        log("heal", ["kind": video ? "video" : "audio", "escalate": escalate, "people": links.count])
        if video && camOn, let cam = camera {
            cam.stop()
            startCamera()
        }
        if !video && !CallEngine.shared.callKitAudio && !CallEngine.shared.manualAudio { ensureAudio(final: true) }
        if escalate || force {
            for l in links.values where force || l.noVideoReports >= CallSession.badReportsToAct || l.noAudioReports >= CallSession.badReportsToAct {
                restartIce(l)
            }
        }
    }

    /** Whether the call went direct or through the relay (for the logs). */
    private func logPath(_ l: Link) {
        l.pc?.statistics { [weak self] report in
            DispatchQueue.main.async {
                guard let self = self else { return }
                let stats = report.statistics
                var pair: LKRTCStatistics?
                for s in stats.values where s.type == "transport" {
                    if let id = s.values["selectedCandidatePairId"] as? String { pair = stats[id] }
                }
                guard let p = pair else { return }
                let local = (p.values["localCandidateId"] as? String).flatMap { stats[$0] }
                let remote = (p.values["remoteCandidateId"] as? String).flatMap { stats[$0] }
                let lt = local?.values["candidateType"] as? String
                let rt = remote?.values["candidateType"] as? String
                self.log("ice_connected", ["path": lt == "relay" || rt == "relay" ? "relay" : "direct", "local": lt ?? "", "remote": rt ?? "", "native": true])
            }
        }
    }

    // MARK: Microphone for captions

    /** The call's health, for finding out why captions or the camera don't work on a phone. Numbers only. */
    private func reportHealth(final: Bool) {
        let engine = CallEngine.shared
        let rtc = LKRTCAudioSession.sharedInstance()
        let mic: String
        switch AVAudioSession.sharedInstance().recordPermission {
        case .granted: mic = "granted"
        case .denied: mic = "denied"
        default: mic = "undetermined"
        }
        log(final ? "native_health_end" : "native_health", [
            "t": healthReports * 5,
            "tapBuffers": engine.micTap.buffers,
            "tapRate": engine.micTap.rate,
            "tapPeak": Int(engine.micTap.rawPeak),
            "renderBuffers": engine.renderTap.buffers,
            "chunks": captions.chunks,
            "maxDb": Int(captions.maxDb),
            "opens": captions.opens,
            "framesMade": captions.sent,
            "framesSent": flushedFrames,
            "captionsOn": captions.enabled,
            "muted": muted,
            "noMic": noMic,
            "micTrack": audioTrack != nil,
            "micPermission": mic,
            "callKitAudio": engine.callKitAudio,
            "manualAudio": engine.manualAudio,
            "audioEnabled": rtc.isAudioEnabled,
            "sessionActive": rtc.isActive,
            "people": links.count,
            "camOn": camOn,
            "camRunning": camera?.running ?? false,
            "camLive": camera?.live ?? false,
            "hidden": hidden,
            // Per call link: audio slots, how many are matched to the call, and how many send our mic.
            "audioSlots": links.values.reduce(0) { $0 + ($1.pc?.transceivers.filter { $0.mediaType == .audio }.count ?? 0) },
            "audioMatched": links.values.reduce(0) { $0 + ($1.pc?.transceivers.filter { $0.mediaType == .audio && $0.mid.count > 0 }.count ?? 0) },
            "audioSending": links.values.reduce(0) { $0 + ($1.audio?.sender.track != nil ? 1 : 0) },
        ])
    }

    private func micChunk(_ c: MicChunk) {
        guard !stopped else { return }
        captions.enabled = !muted && audioTrack != nil
        captions.push(c, remoteDb: CallEngine.shared.renderTap.take())
    }

    // MARK: Video tracks for the views

    func videoTrack(for key: String) -> (LKRTCVideoTrack, Bool)? {
        if key == "local" {
            guard camOn, let c = camera, c.running else { return nil }
            return (c.track, c.facing == .front)
        }
        guard let l = links[key], let t = l.remoteVideo else { return nil }
        return (t, false)
    }

    /** Opus with forward error correction and silence suppression (lib/call.ts tuneOpus). */
    static func tuneOpus(_ sdp: String) -> String {
        guard let r = sdp.range(of: "a=rtpmap:(\\d+) opus/48000", options: [.regularExpression, .caseInsensitive]) else { return sdp }
        let line = String(sdp[r])
        guard let pt = line.split(separator: ":").last?.split(separator: " ").first else { return sdp }
        var lines = sdp.components(separatedBy: "\r\n")
        if let i = lines.firstIndex(where: { $0.hasPrefix("a=fmtp:\(pt) ") }) {
            var params = String(lines[i].dropFirst("a=fmtp:\(pt) ".count))
            let have = params.split(separator: ";").map { $0.trimmingCharacters(in: .whitespaces).split(separator: "=").first.map(String.init) ?? "" }
            for w in ["useinbandfec=1", "usedtx=1"] where !have.contains(String(w.split(separator: "=")[0])) { params += ";\(w)" }
            lines[i] = "a=fmtp:\(pt) \(params)"
        } else if let i = lines.firstIndex(where: { $0.lowercased().hasPrefix("a=rtpmap:\(pt) opus/48000") }) {
            lines.insert("a=fmtp:\(pt) useinbandfec=1;usedtx=1", at: i + 1)
        }
        return lines.joined(separator: "\r\n")
    }
}

// MARK: WebRTC callbacks (on WebRTC's threads: everything goes to the main queue)

extension CallSession: LKRTCPeerConnectionDelegate {
    private func link(for pc: LKRTCPeerConnection) -> Link? { links.values.first { $0.pc === pc } }

    func peerConnection(_ peerConnection: LKRTCPeerConnection, didChange stateChanged: LKRTCSignalingState) {}
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didAdd stream: LKRTCMediaStream) {}
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didRemove stream: LKRTCMediaStream) {}
    func peerConnectionShouldNegotiate(_ peerConnection: LKRTCPeerConnection) {}
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didChange newState: LKRTCIceConnectionState) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, newState == .failed, let l = self.link(for: peerConnection) else { return }
            self.onPcState(l, peerConnection, .failed)
        }
    }
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didChange newState: LKRTCIceGatheringState) {}
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didGenerate candidate: LKRTCIceCandidate) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, let l = self.link(for: peerConnection) else { return }
            var c: [String: Any] = ["candidate": candidate.sdp, "sdpMLineIndex": Int(candidate.sdpMLineIndex)]
            if let mid = candidate.sdpMid { c["sdpMid"] = mid }
            if !l.described { return l.localCands.append(c) }
            self.send(["t": "signal", "to": l.id, "data": ["kind": "candidate", "session": l.session, "candidate": c]])
        }
    }
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didRemove candidates: [LKRTCIceCandidate]) {}
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didOpen dataChannel: LKRTCDataChannel) {}
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didChange newState: LKRTCPeerConnectionState) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, let l = self.link(for: peerConnection) else { return }
            self.onPcState(l, peerConnection, newState)
        }
    }
    func peerConnection(_ peerConnection: LKRTCPeerConnection, didAdd rtpReceiver: LKRTCRtpReceiver, streams mediaStreams: [LKRTCMediaStream]) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, let l = self.link(for: peerConnection), let track = rtpReceiver.track else { return }
            if let a = track as? LKRTCAudioTrack {
                l.remoteAudio = a
                a.isEnabled = !(self.inRoom && l.inRoom)
            } else if let v = track as? LKRTCVideoTrack {
                l.remoteVideo = v
                VideoViews.shared.refresh()
            }
            self.emitPeer(l)
        }
    }
}

extension CallSession: LKRTCDataChannelDelegate {
    func dataChannelDidChangeState(_ dataChannel: LKRTCDataChannel) {
        DispatchQueue.main.async { [weak self] in
            guard dataChannel.readyState == .open else { return }
            self?.sendHello(dataChannel)
        }
    }

    func dataChannel(_ dataChannel: LKRTCDataChannel, didReceiveMessageWith buffer: LKRTCDataBuffer) {
        guard !buffer.isBinary, buffer.data.count < 400_000, let text = String(data: buffer.data, encoding: .utf8) else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self = self, let l = self.links.values.first(where: { $0.dc === dataChannel }) else { return }
            self.emit("hello", ["id": l.id, "msg": text])
        }
    }
}

extension CallSession: URLSessionWebSocketDelegate {
    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        socketOpened(webSocketTask)
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        socketClosed(webSocketTask, code: closeCode.rawValue)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let ws = task as? URLSessionWebSocketTask else { return }
        socketClosed(ws, code: ws.closeCode == .invalid ? nil : ws.closeCode.rawValue)
    }
}

// MARK: - Video: native views where the web page puts its video boxes

/// The web page lays out the call; where a video goes it leaves a see-through box and tells us
/// its place (lib/nativeCall.ts, components/NativeVideo.tsx). The video views sit under the web
/// view (which is see-through while any are shown), so captions and buttons stay on top.
final class VideoViews: NSObject, LKRTCVideoViewDelegate {
    static let shared = VideoViews()

    struct Slot {
        let id: String
        let track: String
        let frame: CGRect
        let fit: String
        let radius: CGFloat
        let mirror: Bool
        /** Drawn above the page (a small picture over an opaque panel); touches still go to the page. */
        let over: Bool
    }

    private final class Shown {
        let view: LKRTCMTLVideoView
        var track: LKRTCVideoTrack?
        var key = ""
        init(view: LKRTCMTLVideoView) { self.view = view }
    }

    weak var webView: WKWebView?
    weak var plugin: SimpaticoRTCPlugin?
    private var container: UIView?
    private var overContainer: UIView?
    /** The colour behind the video (the page's own background, so light and dark both look right). */
    var background = UIColor(red: 11 / 255, green: 13 / 255, blue: 16 / 255, alpha: 1)
    private var slots: [Slot] = []
    /** The page's width in its own pixels when the slots were measured (0: not sent, an older page). */
    private var pageWidth: CGFloat = 0
    private var shown: [String: Shown] = [:]
    private var savedBackground: UIColor?
    private var seeThrough = false
    /** The camera shown before a call starts (the Join screen), handed to the call when it starts. */
    private var preview: LocalCamera?

    func set(_ list: [Slot], pageWidth: CGFloat = 0) {
        slots = list
        self.pageWidth = pageWidth
        refresh()
    }

    /**
     * Page pixels to screen points. The page is laid out at the window's width (width=device-width,
     * scale 1), so they are the same, on any iPhone or iPad, in any orientation or window size. Only
     * if iOS shows the page zoomed out (an iPad web view can lay a page out wider than a narrow
     * window and shrink it to fit) are the boxes shrunk to match. Never enlarged: the page can't be
     * zoomed in, so a larger ratio is only a measurement from before the window was resized.
     */
    private func pageScale(_ web: WKWebView) -> CGFloat {
        guard pageWidth > 0, web.bounds.width > 0 else { return 1 }
        let k = web.bounds.width / pageWidth
        return k < 0.99 ? k : 1
    }

    /** Draw the slots again (a track or slot changed). Main queue. */
    func refresh() {
        guard let web = webView else { return }
        if slots.isEmpty {
            for (_, s) in shown { detach(s) }
            for (_, s) in shown { s.view.removeFromSuperview() }
            shown = [:]
            setSeeThrough(false, web)
            return
        }
        let under = ensureContainer(web)
        under.backgroundColor = background
        let overBox = ensureOver(web)
        setSeeThrough(slots.contains { !$0.over }, web)
        let k = pageScale(web)
        var keep = Set<String>()
        for slot in slots {
            keep.insert(slot.id)
            let frame = k == 1 ? slot.frame : CGRect(x: slot.frame.minX * k, y: slot.frame.minY * k, width: slot.frame.width * k, height: slot.frame.height * k)
            let s: Shown
            if let have = shown[slot.id] {
                s = have
            } else {
                let v = LKRTCMTLVideoView(frame: frame)
                v.delegate = self
                v.clipsToBounds = true
                v.backgroundColor = .clear
                s = Shown(view: v)
                shown[slot.id] = s
            }
            let box = slot.over ? overBox : under
            if s.view.superview !== box { box.addSubview(s.view) }
            s.view.transform = .identity
            s.view.frame = frame
            s.view.layer.cornerRadius = slot.radius * k
            s.view.videoContentMode = slot.fit == "contain" ? .scaleAspectFit : .scaleAspectFill
            let found = track(for: slot.track)
            if s.track !== found?.0 {
                detach(s)
                if let t = found?.0 {
                    t.add(s.view)
                    s.track = t
                }
            }
            s.key = slot.track
            s.view.isHidden = found == nil
            if slot.mirror || (found?.1 ?? false) && slot.track == "local" { s.view.transform = CGAffineTransform(scaleX: -1, y: 1) }
            box.bringSubviewToFront(s.view)
        }
        for (id, s) in shown where !keep.contains(id) {
            detach(s)
            s.view.removeFromSuperview()
            shown[id] = nil
        }
    }

    private func track(for key: String) -> (LKRTCVideoTrack, Bool)? {
        if let session = CallSession.current { return session.videoTrack(for: key) }
        if key == "local", let p = preview, p.running { return (p.track, p.facing == .front) }
        return nil
    }

    private func detach(_ s: Shown) {
        s.track?.remove(s.view)
        s.track = nil
    }

    private func ensureContainer(_ web: WKWebView) -> UIView {
        if let c = container, c.superview === web { return c }
        let c = UIView(frame: web.bounds)
        c.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        c.isUserInteractionEnabled = false
        c.backgroundColor = UIColor(red: 11 / 255, green: 13 / 255, blue: 16 / 255, alpha: 1)
        web.insertSubview(c, at: 0)
        container = c
        return c
    }

    private func ensureOver(_ web: WKWebView) -> UIView {
        if let c = overContainer, c.superview === web {
            web.bringSubviewToFront(c)
            return c
        }
        let c = UIView(frame: web.bounds)
        c.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        c.isUserInteractionEnabled = false
        c.backgroundColor = .clear
        web.addSubview(c)
        overContainer = c
        return c
    }

    private func setSeeThrough(_ on: Bool, _ web: WKWebView) {
        guard on != seeThrough else { return }
        seeThrough = on
        if on {
            savedBackground = web.backgroundColor
            web.isOpaque = false
            web.backgroundColor = .clear
            web.scrollView.backgroundColor = .clear
            container?.isHidden = false
        } else {
            web.isOpaque = true
            web.backgroundColor = savedBackground ?? UIColor(red: 11 / 255, green: 13 / 255, blue: 16 / 255, alpha: 1)
            web.scrollView.backgroundColor = web.backgroundColor
            container?.isHidden = true
        }
    }

    func videoView(_ videoView: LKRTCVideoRenderer, didChangeVideoSize size: CGSize) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, let (id, _) = self.shown.first(where: { $0.value.view === (videoView as AnyObject) }) else { return }
            self.plugin?.notifyListeners("video", data: ["slot": id, "width": size.width, "height": size.height])
        }
    }

    // MARK: The camera before the call (Join screen)

    func startPreview(facing: AVCaptureDevice.Position, done: @escaping (String) -> Void) {
        if CallSession.current != nil { return done("ok") }
        let cam = preview ?? LocalCamera(factory: CallEngine.shared.factory)
        preview = cam
        cam.onChange = { [weak self] in self?.refresh() }
        if cam.live { refresh(); return done("ok") }
        cam.start(facing: facing) { [weak self] result in
            self?.refresh()
            done(result)
        }
    }

    func stopPreview() {
        preview?.stop()
        preview?.onChange = nil
        preview = nil
        refresh()
    }

    /** The call starts: it carries on with the camera already on (no flicker, no second prompt). */
    func takePreview() -> LocalCamera? {
        let p = preview
        preview = nil
        p?.onChange = nil
        return p
    }
}

// MARK: - The web app's side: Capacitor.Plugins.SimpaticoRTC (lib/nativeCall.ts)

@objc(SimpaticoRTCPlugin)
public class SimpaticoRTCPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "SimpaticoRTCPlugin"
    public let jsName = "SimpaticoRTC"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "info", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setUp", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "preview", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "attach", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "send", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "mute", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "camera", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "flip", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "audioOnly", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "inRoom", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "focus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "retry", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "fixVideo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "leave", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "handOver", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "slots", returnType: CAPPluginReturnPromise),
    ]

    override public func load() {
        DispatchQueue.main.async {
            VideoViews.shared.webView = self.bridge?.webView
            VideoViews.shared.plugin = self
            CallSession.current?.plugin = self
        }
    }

    @objc func info(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            // 2: handOver, the "engine" report.
            call.resolve(["version": 2, "active": CallSession.current?.room ?? NSNull()])
        }
    }

    /**
     * On every start of the web app: whether calls run natively (it can be switched off), and what
     * a call answered on the lock screen joins with (name, languages: the web app's own settings).
     */
    @objc func setUp(_ call: CAPPluginCall) {
        let on = call.getBool("on") ?? false
        let identity = call.getObject("identity")
        DispatchQueue.main.async {
            NativeCalls.setOn(on)
            if let id = identity { NativeCalls.saveIdentity(id) }
            call.resolve(["active": CallSession.current?.room ?? NSNull()])
        }
    }

    @objc func preview(_ call: CAPPluginCall) {
        let on = call.getBool("on") ?? true
        let facing: AVCaptureDevice.Position = call.getString("facing") == "environment" ? .back : .front
        DispatchQueue.main.async {
            if !on {
                VideoViews.shared.stopPreview()
                return call.resolve(["result": "off"])
            }
            VideoViews.shared.startPreview(facing: facing) { result in call.resolve(["result": result]) }
        }
    }

    @objc func start(_ call: CAPPluginCall) {
        guard let room = call.getString("room"), PhoneCalls.validCode(room), let peerId = call.getString("peerId"), let join = call.getObject("join") else {
            return call.reject("bad request")
        }
        let audioOnly = call.getBool("audioOnly") ?? false
        let video = call.getBool("video") ?? true
        let photo = call.getString("photo")
        let key = call.getString("key")
        let focus = call.getBool("voiceFocus") ?? true
        let relay = call.getBool("relay") ?? false
        DispatchQueue.main.async {
            // Already in this call (answered on the call screen, or the page was reloaded): carry on.
            if let s = CallSession.current, s.room == room {
                s.plugin = self
                return call.resolve(["attached": true, "snapshot": s.snapshot()])
            }
            CallSession.current?.leave(reason: "local")
            let s = CallSession(room: room, peerId: peerId, join: join, origin: SimpaticoServer.origin, audioOnly: audioOnly, video: video, photo: photo, key: key, voiceFocus: focus)
            s.plugin = self
            s.start(relay: relay)
            call.resolve(["attached": false, "snapshot": s.snapshot()])
        }
    }

    @objc func attach(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let s = CallSession.current else { return call.resolve([:]) }
            s.plugin = self
            call.resolve(["snapshot": s.snapshot()])
        }
    }

    private func session(_ call: CAPPluginCall, _ fn: @escaping (CallSession) -> Void) {
        let room = call.getString("room")
        DispatchQueue.main.async {
            if let s = CallSession.current, room == nil || s.room == room { fn(s) }
            call.resolve()
        }
    }

    @objc func send(_ call: CAPPluginCall) {
        let text = call.getString("msg") ?? ""
        session(call) { $0.forward(text) }
    }

    @objc func mute(_ call: CAPPluginCall) {
        let on = call.getBool("muted") ?? false
        session(call) { $0.setMuted(on) }
    }

    @objc func camera(_ call: CAPPluginCall) {
        let on = call.getBool("on") ?? false
        session(call) { $0.setCamera(on) }
    }

    @objc func flip(_ call: CAPPluginCall) {
        session(call) { $0.switchCamera() }
    }

    @objc func audioOnly(_ call: CAPPluginCall) {
        let on = call.getBool("on") ?? false
        session(call) { $0.setAudioOnly(on) }
    }

    @objc func inRoom(_ call: CAPPluginCall) {
        let on = call.getBool("on") ?? false
        session(call) { $0.setInRoom(on) }
    }

    @objc func focus(_ call: CAPPluginCall) {
        let on = call.getBool("on") ?? true
        session(call) { $0.setVoiceFocus(on) }
    }

    @objc func retry(_ call: CAPPluginCall) {
        session(call) { $0.retry() }
    }

    @objc func fixVideo(_ call: CAPPluginCall) {
        session(call) { $0.fixVideo() }
    }

    @objc func leave(_ call: CAPPluginCall) {
        session(call) { $0.leave(reason: "local") }
    }

    @objc func handOver(_ call: CAPPluginCall) {
        session(call) { $0.handOver() }
    }

    @objc func slots(_ call: CAPPluginCall) {
        let list = (call.getArray("slots") as? [[String: Any]]) ?? []
        let slots: [VideoViews.Slot] = list.compactMap { d in
            guard let id = d["slot"] as? String, let track = d["track"] as? String else { return nil }
            let n: (String) -> CGFloat = { k in CGFloat((d[k] as? NSNumber)?.doubleValue ?? 0) }
            return VideoViews.Slot(id: id, track: track, frame: CGRect(x: n("x"), y: n("y"), width: n("w"), height: n("h")), fit: d["fit"] as? String ?? "cover", radius: n("radius"), mirror: d["mirror"] as? Bool ?? false, over: d["over"] as? Bool ?? false)
        }
        let bg = call.getString("bg").flatMap(SimpaticoRTCPlugin.color)
        let pageWidth = CGFloat(call.getDouble("vw") ?? 0)
        DispatchQueue.main.async {
            if let bg = bg { VideoViews.shared.background = bg }
            VideoViews.shared.set(slots, pageWidth: pageWidth)
            call.resolve()
        }
    }
}

extension SimpaticoRTCPlugin {
    /** "rgb(r, g, b)" or "rgba(r, g, b, a)" from getComputedStyle. */
    static func color(_ css: String) -> UIColor? {
        let nums = css.split(whereSeparator: { !"0123456789.".contains($0) }).compactMap { Double($0) }
        guard nums.count >= 3 else { return nil }
        if nums.count >= 4 && nums[3] == 0 { return nil }
        return UIColor(red: nums[0] / 255, green: nums[1] / 255, blue: nums[2] / 255, alpha: 1)
    }
}

// MARK: - Settings the native side keeps for calls answered before the web app is up

enum NativeCalls {
    private static let onKey = "rtc.native"
    private static let identityKey = "rtc.identity"

    /** Calls run natively (the web app turns it on; it can be switched off from the server). */
    static var isOn: Bool { UserDefaults.standard.bool(forKey: onKey) }

    static func setOn(_ on: Bool) {
        UserDefaults.standard.set(on, forKey: onKey)
    }

    static func saveIdentity(_ identity: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: identity) else { return }
        UserDefaults.standard.set(data, forKey: identityKey)
    }

    private static func identity() -> [String: Any]? {
        guard let data = UserDefaults.standard.data(forKey: identityKey) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }

    /**
     * Accept on the phone's call screen (PhoneCalls.swift): join the call now, natively, so there
     * is sound at once, even with the phone locked. The web app shows it once it's opened.
     */
    @discardableResult
    static func answer(room: String, video: Bool) -> Bool {
        guard isOn, let id = identity(), var join = id["join"] as? [String: Any] else { return false }
        if let s = CallSession.current {
            if s.room == room { return true }
            s.leave(reason: "local")
        }
        var peers = id["peers"] as? [String: String] ?? [:]
        let peerId = peers[room] ?? UUID().uuidString.lowercased()
        peers[room] = peerId
        var updated = id
        updated["peers"] = peers
        saveIdentity(updated)
        join["inRoom"] = false
        let s = CallSession(room: room, peerId: peerId, join: join, origin: SimpaticoServer.origin, audioOnly: !video, video: video, photo: id["photo"] as? String, key: id["key"] as? String, voiceFocus: id["voiceFocus"] as? Bool ?? true)
        s.start(relay: false)
        return true
    }
}
