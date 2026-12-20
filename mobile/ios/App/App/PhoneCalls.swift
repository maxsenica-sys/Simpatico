import UIKit
import AVFoundation
import CallKit
import Capacitor
import Intents
import PushKit
import WebKit

// MARK: - Phone app calls (on by default: the web app turns it on, the person can turn it off on
// the Me page, under Incoming calls)
//
// With it on, Simpatico calls are told to iOS's own call system (CallKit), so they are listed in
// the Phone app's Recents (incoming, outgoing, missed; the person's name, "Simpatico" beneath;
// tapping one calls them back), and a call to this phone rings full screen even when the app is
// closed or the phone is locked (a VoIP push from the server, which must be shown as a call).
//
// THE KNOWN RISK, and how this code keeps it small. The call's sound and video run inside the web
// view (WebRTC), which looks after its own audio; CallKit also takes over the app's audio session
// when a call is answered or started. Apple's engineers describe the two as not designed to work
// together, and the usual symptom is a call with no sound. So:
//  - Before each call is told to CallKit, the audio session is set up exactly as the app always
//    sets it (AppDelegate: play and record, video-chat mode, loudspeaker, Bluetooth), so CallKit
//    takes over a session that already suits the web view. This code never activates or
//    deactivates the session itself: CallKit does both.
//  - When CallKit hands the session over (didActivate), after an interruption, or whenever the
//    web view's microphone is paused during a call, the web view's microphone is switched back on.
//  - If it stays paused, CallKit is let go of for that call (it is reported ended; the Recents
//    entry stays) and the call carries on in the app exactly as it does with this switched off.
//  - Off: nothing here runs. No CallKit provider is made and no VoIP push registration is made
//    (registering without reporting every push gets an app's pushes stopped by iOS).
//  - Not in mainland China, where CallKit may not be used.
//
// Each call is known by its room code: the web app's id for it. The Recents entry's handle is the
// room that calls that person back (our private room with them, or their call card).

final class PhoneCalls: NSObject {
    static let shared = PhoneCalls()

    private static let onKey = "calls.on"
    private static let tokenKey = "calls.voipToken"
    /** A call nobody answers stops ringing after this long and is listed as missed. */
    private static let ringSeconds: TimeInterval = 60

    /** CallKit may not be used in mainland China (App Store rule): there the switch isn't offered. */
    static let available: Bool = {
        let region: String?
        if #available(iOS 16.0, *) {
            region = Locale.current.region?.identifier
        } else {
            region = Locale.current.regionCode
        }
        return region != "CN" && region != "CHN"
    }()

    var isOn: Bool { PhoneCalls.available && UserDefaults.standard.bool(forKey: PhoneCalls.onKey) }

    /** Room codes: 6 or 10 lower-case letters and digits. Nothing else is used as a call's id or handle. */
    static func validCode(_ text: String?) -> Bool {
        guard let text = text, text.count == 6 || text.count == 10 else { return false }
        // a-z, 0-9
        return text.unicodeScalars.allSatisfy { s in (97...122).contains(s.value) || (48...57).contains(s.value) }
    }

    final class Call {
        let uuid = UUID()
        let id: String
        var name: String
        var handle: String
        let outgoing: Bool
        let video: Bool
        /** Incoming: accepted (on the call screen, or in the app). */
        var answered = false
        /** Outgoing: the other person joined. */
        var connected = false
        var muted = false
        /** Rung by a VoIP push: the ring's one-time token, for "can't talk" from Decline. */
        var token: String?
        /** Accepted in the app (its own ring screen): answered here at once, the web app is already joining. */
        var inApp = false
        /** "Test my ringing" (Me page): rings like a call, joins nothing, ends by itself. */
        var test = false
        var ringTimer: Timer?
        /** The microphone check's second look is pending. */
        var checking = false

        init(id: String, name: String, handle: String, outgoing: Bool, video: Bool) {
            self.id = id
            self.name = name
            self.handle = handle
            self.outgoing = outgoing
            self.video = video
        }
    }

    private var provider: CXProvider?
    private let controller = CXCallController()
    private var registry: PKPushRegistry?
    private var calls: [UUID: Call] = [:]
    /** Ends the web app asked for: not reported back to it. */
    private var endingHere = Set<UUID>()
    private weak var plugin: SimpaticoCallsPlugin?
    private weak var webView: WKWebView?
    /** Events from before the web app was listening (the app was started by a call). */
    private var held: [(String, [String: Any])] = []
    private var captureObservation: NSKeyValueObservation?
    private var interruptionObserver: NSObjectProtocol?
    /** CallKit has the audio session active for a call. */
    private var audioActive = false

    private(set) var voipToken: String? = UserDefaults.standard.string(forKey: PhoneCalls.tokenKey)

    /** A call is with CallKit now (MainViewController then leaves the audio session to it). */
    var hasCall: Bool { !calls.isEmpty }

    private func call(_ id: String) -> Call? {
        calls.values.first { $0.id == id }
    }

    // MARK: Switching on and off

    /** At launch (AppDelegate). A VoIP push may be what started the app: be ready for it now. */
    func start() {
        guard isOn else { return }
        _ = makeProvider()
        registerPushes()
    }

    func setOn(_ wanted: Bool) {
        let on = wanted && PhoneCalls.available
        UserDefaults.standard.set(on, forKey: PhoneCalls.onKey)
        if on {
            _ = makeProvider()
            registerPushes()
            return
        }
        // Stop VoIP pushes at once (the web app also tells the server to forget the token).
        registry?.desiredPushTypes = []
        registry?.delegate = nil
        registry = nil
        for c in Array(calls.values) { ended(c, reason: .remoteEnded) }
        provider?.invalidate()
        provider = nil
        audioActive = false
    }

    func status() -> [String: Any] {
        ["available": PhoneCalls.available, "on": isOn, "token": voipToken ?? NSNull()]
    }

    private func makeProvider() -> CXProvider {
        if let p = provider { return p }
        let config = CXProviderConfiguration()
        config.supportsVideo = true
        config.maximumCallGroups = 1
        config.maximumCallsPerCallGroup = 1
        config.supportedHandleTypes = [.generic]
        config.includesCallsInRecents = true
        config.ringtoneSound = "ring.wav"
        if let icon = UIImage(named: "CallIcon") { config.iconTemplateImageData = icon.pngData() }
        let p = CXProvider(configuration: config)
        p.setDelegate(self, queue: nil)
        provider = p
        if interruptionObserver == nil {
            interruptionObserver = NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
                guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                      AVAudioSession.InterruptionType(rawValue: raw) == .ended else { return }
                self?.checkMicrophone(after: 0.5)
            }
        }
        return p
    }

    private func registerPushes() {
        guard registry == nil else { return }
        let r = PKPushRegistry(queue: .main)
        r.delegate = self
        r.desiredPushTypes = [.voIP]
        registry = r
    }

    /**
     * The audio settings the app always uses (AppDelegate), set again before CallKit takes the
     * session for a call, so it takes over one that already suits the web view. Never activated
     * here: CallKit activates it.
     */
    private func prepareAudio() {
        try? AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .videoChat, options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP])
    }

    private func update(for c: Call) -> CXCallUpdate {
        let u = CXCallUpdate()
        u.remoteHandle = CXHandle(type: .generic, value: c.handle)
        u.localizedCallerName = c.name
        u.hasVideo = c.video
        u.supportsHolding = false
        u.supportsGrouping = false
        u.supportsUngrouping = false
        u.supportsDTMF = false
        return u
    }

    // MARK: Calls, as the web app reports them

    /** I'm calling someone (I opened our room and wait alone there). */
    func outgoing(id: String, name: String, handle: String, video: Bool) {
        guard isOn, calls.isEmpty else { return }
        _ = makeProvider()
        prepareAudio()
        let c = Call(id: id, name: name, handle: handle, outgoing: true, video: video)
        calls[c.uuid] = c
        let action = CXStartCallAction(call: c.uuid, handle: CXHandle(type: .generic, value: handle))
        action.isVideo = video
        controller.request(CXTransaction(action: action)) { [weak self] error in
            guard error != nil else { return }
            DispatchQueue.main.async { self?.forget(c) }
        }
    }

    /**
     * A call I accepted in the app itself (its own ring screen, or a notification's Accept). It is
     * told to CallKit as an incoming call and answered at once, so it is listed like any other.
     */
    func incomingAnswered(id: String, name: String, handle: String, video: Bool) {
        guard isOn, calls.isEmpty else { return }
        reportIncoming(id: id, name: name, handle: handle, video: video, token: nil, inApp: true) { _ in }
    }

    /** The other person is in the call (and, now it's known, who they are and how to call them back). */
    func connected(id: String, name: String?, handle: String?) {
        guard let c = call(id), let provider = provider else { return }
        var changed = false
        if let name = name, !name.isEmpty, name != c.name {
            c.name = name
            changed = true
        }
        if let handle = handle, PhoneCalls.validCode(handle), handle != c.handle {
            c.handle = handle
            changed = true
        }
        if changed { provider.reportCall(with: c.uuid, updated: update(for: c)) }
        if c.outgoing && !c.connected {
            c.connected = true
            provider.reportOutgoingCall(with: c.uuid, connectedAt: Date())
        }
    }

    /** Mute switched in the app: the call screen shows the same. */
    func muted(id: String, muted: Bool) {
        guard let c = call(id), c.muted != muted else { return }
        c.muted = muted
        controller.request(CXTransaction(action: CXSetMutedCallAction(call: c.uuid, muted: muted))) { _ in }
    }

    /**
     * The call is over. "local": I hung up (or cancelled) in the app. Otherwise how it ended
     * elsewhere: "remote" (they hung up), "answeredElsewhere", "declinedElsewhere", "unanswered", "failed".
     */
    func end(id: String, reason: String) {
        guard let c = call(id) else { return }
        switch reason {
        case "local":
            endingHere.insert(c.uuid)
            controller.request(CXTransaction(action: CXEndCallAction(call: c.uuid))) { [weak self] error in
                guard error != nil else { return }
                DispatchQueue.main.async { self?.ended(c, reason: .remoteEnded) }
            }
        case "answeredElsewhere": ended(c, reason: .answeredElsewhere)
        case "declinedElsewhere": ended(c, reason: .declinedElsewhere)
        case "unanswered": ended(c, reason: .unanswered)
        case "failed": ended(c, reason: .failed)
        default: ended(c, reason: .remoteEnded)
        }
    }

    // MARK: Ringing

    private func reportIncoming(id: String, name: String, handle: String, video: Bool, token: String?, inApp: Bool, test: Bool = false, done: @escaping (Bool) -> Void) {
        let provider = makeProvider()
        prepareAudio()
        let c = Call(id: id, name: name, handle: handle, outgoing: false, video: video)
        c.token = token
        c.inApp = inApp
        c.test = test
        calls[c.uuid] = c
        provider.reportNewIncomingCall(with: c.uuid, update: update(for: c)) { [weak self] error in
            DispatchQueue.main.async {
                guard let self = self else { return done(false) }
                // Turned away (Do Not Disturb, a blocked caller, or the call is already known).
                if error != nil {
                    self.forget(c)
                    return done(false)
                }
                if inApp {
                    self.controller.request(CXTransaction(action: CXAnswerCallAction(call: c.uuid))) { _ in }
                } else if self.calls[c.uuid] != nil {
                    if !test { self.emit("ringing", ["id": c.id]) }
                    c.ringTimer = Timer.scheduledTimer(withTimeInterval: test ? 15 : PhoneCalls.ringSeconds, repeats: false) { [weak self] _ in
                        self?.ended(c, reason: .unanswered)
                    }
                }
                done(true)
            }
        }
    }

    /** A call ended without our being asked to end it (or as the web app said): tell CallKit and the web app. */
    private func ended(_ c: Call, reason: CXCallEndedReason) {
        guard calls[c.uuid] != nil else { return }
        forget(c)
        provider?.reportCall(with: c.uuid, endedAt: Date(), reason: reason)
        emit("ended", ["id": c.id])
    }

    private func forget(_ c: Call) {
        c.ringTimer?.invalidate()
        c.ringTimer = nil
        calls[c.uuid] = nil
        endingHere.remove(c.uuid)
    }

    /**
     * A VoIP push must always be shown as a call, every time: iOS ends an app that doesn't, and
     * stops its VoIP pushes if it keeps happening. One with nothing to ring for (the ring is already
     * over, or this was switched off a moment ago) is shown and ended at once.
     */
    private func reportAndEnd(name: String, room: String?, reason: CXCallEndedReason, _ completion: @escaping () -> Void) {
        let provider = makeProvider()
        let uuid = UUID()
        let u = CXCallUpdate()
        u.remoteHandle = CXHandle(type: .generic, value: room ?? "simpatico")
        u.localizedCallerName = name
        u.hasVideo = true
        provider.reportNewIncomingCall(with: uuid, update: u) { _ in
            DispatchQueue.main.async {
                provider.reportCall(with: uuid, endedAt: Date(), reason: reason)
                completion()
            }
        }
    }

    /**
     * The receipt for a ring (server/calling.ts): this phone got the push, and whether its call
     * screen is showing it. The caller sees "Ringing" only once a phone says it really rings.
     */
    private func receipt(_ token: String?, shown: Bool) {
        guard let token = token, let voip = voipToken else { return }
        CallsRequest.post("/api/ring/delivered", ["token": token, "voip": voip, "shown": shown])
    }

    private func incomingPush(_ p: [AnyHashable: Any], _ completion: @escaping () -> Void) {
        let room = (p["room"] as? String).flatMap { PhoneCalls.validCode($0) ? $0 : nil }
        let name = (p["name"] as? String).map { String($0.trimmingCharacters(in: .whitespacesAndNewlines).prefix(60)) }.flatMap { $0.isEmpty ? nil : $0 } ?? "Simpatico"
        let token = (p["token"] as? String).flatMap { $0.count < 64 ? $0 : nil }
        if p["kind"] as? String == "test" {
            // "Test my ringing": ring like a real call (whatever the switch says, so the test is
            // honest), then say so. Not while a real call is going on.
            guard calls.isEmpty, let room = room else {
                receipt(token, shown: false)
                return reportAndEnd(name: name, room: room, reason: .unanswered, completion)
            }
            return reportIncoming(id: room, name: name, handle: room, video: false, token: token, inApp: false, test: true) { [weak self] shown in
                self?.receipt(token, shown: shown)
                completion()
            }
        }
        if p["kind"] as? String == "end" {
            // The caller hung up, or the call was answered on another phone: stop ringing.
            if let room = room, let c = call(room), !c.outgoing, !c.answered {
                ended(c, reason: p["reason"] as? String == "answered" ? .answeredElsewhere : .remoteEnded)
                return completion()
            }
            // A call is going on: nothing more needs showing. Otherwise the ring already stopped here.
            if !calls.isEmpty { return completion() }
            return reportAndEnd(name: name, room: room, reason: .answeredElsewhere, completion)
        }
        // A ring. Switched off since (the server hadn't heard yet): shown as missed at once.
        guard isOn, let room = room else {
            receipt(token, shown: false)
            return reportAndEnd(name: name, room: room, reason: .unanswered, completion)
        }
        // Already ringing for it, or in a call: one call at a time.
        if !calls.isEmpty {
            if call(room) == nil { receipt(token, shown: false) }
            return completion()
        }
        reportIncoming(id: room, name: name, handle: room, video: (p["video"] as? Bool) ?? true, token: token, inApp: false) { [weak self] shown in
            self?.receipt(token, shown: shown)
            completion()
        }
    }

    // MARK: Recents

    /** A call in the Phone app's Recents was tapped: call that person back. True if it was one of ours. */
    func open(_ activity: NSUserActivity) -> Bool {
        guard let intent = activity.interaction?.intent else { return false }
        let person: INPerson?
        if let i = intent as? INStartCallIntent {
            person = i.contacts?.first
        } else if let i = intent as? INStartVideoCallIntent {
            person = i.contacts?.first
        } else if let i = intent as? INStartAudioCallIntent {
            person = i.contacts?.first
        } else {
            return false
        }
        guard let handle = person?.personHandle?.value, PhoneCalls.validCode(handle) else { return true }
        emit("open", ["id": handle, "name": person?.displayName ?? "", "at": Date().timeIntervalSince1970 * 1000], keep: true)
        return true
    }

    // MARK: The web view's microphone

    /** The plugin is loaded: events go to the web app from now on. */
    func attach(_ plugin: SimpaticoCallsPlugin, webView: WKWebView?) {
        self.plugin = plugin
        self.webView = webView
        if #available(iOS 15.0, *), let web = webView, captureObservation == nil {
            captureObservation = web.observe(\.microphoneCaptureState, options: [.new]) { [weak self] _, _ in
                DispatchQueue.main.async { self?.checkMicrophone(after: 0.5) }
            }
        }
        let all = held
        held = []
        for (event, data) in all { plugin.notifyListeners(event, data: data, retainUntilConsumed: true) }
    }

    /** The call CallKit holds the audio for right now (started, or answered), if any. */
    private var liveCall: Call? {
        calls.values.first { $0.outgoing || $0.answered }
    }

    /**
     * During a call with CallKit holding the audio: if the web view's microphone has been paused
     * (CallKit taking the session over can do that), switch it back on; if it is still paused a
     * few seconds later, let go of CallKit for this call so the web view has the audio to itself
     * again, as with this switched off. A microphone the person muted (here or on the call screen)
     * is left alone.
     */
    private func checkMicrophone(after delay: TimeInterval) {
        guard #available(iOS 15.0, *) else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self = self, self.audioActive, let c = self.liveCall, !c.muted, !c.checking,
                  let web = self.webView, web.microphoneCaptureState == .muted else { return }
            web.setMicrophoneCaptureState(.active, completionHandler: nil)
            c.checking = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
                c.checking = false
                guard let self = self, self.calls[c.uuid] != nil, !c.muted, let web = self.webView,
                      web.microphoneCaptureState == .muted else { return }
                self.release(c)
            }
        }
    }

    /** Let go of CallKit for this call: it's reported ended (the Recents entry stays); the call goes on in the app. */
    private func release(_ c: Call) {
        forget(c)
        provider?.reportCall(with: c.uuid, endedAt: Date(), reason: .remoteEnded)
        emit("released", ["id": c.id])
        if #available(iOS 15.0, *) { webView?.setMicrophoneCaptureState(.active, completionHandler: nil) }
    }

    // MARK: To the web app

    /** `keep`: held until the web app listens (it may not be loaded yet: the app was started by this). */
    private func emit(_ event: String, _ data: [String: Any], keep: Bool = false) {
        if let plugin = plugin {
            plugin.notifyListeners(event, data: data, retainUntilConsumed: keep)
        } else if keep {
            held.append((event, data))
        }
    }

    /** Decline on the call screen: tell the caller "can't talk", as the notification's button does. */
    private func declined(token: String) {
        var body: [String: Any] = ["token": token, "reply": "busy"]
        if let v = voipToken { body["voip"] = v }
        CallsRequest.post("/api/ring/reply", body)
    }
}

extension PhoneCalls: CXProviderDelegate {
    func providerDidReset(_ provider: CXProvider) {
        audioActive = false
        // A call running natively carries on, with the sound turned on by the app itself.
        if CallSession.current != nil { CallEngine.shared.callKitDeactivated(AVAudioSession.sharedInstance()) }
        for c in Array(calls.values) {
            forget(c)
            emit("ended", ["id": c.id])
        }
    }

    func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
        guard let c = calls[action.callUUID] else { return action.fail() }
        action.fulfill()
        provider.reportOutgoingCall(with: c.uuid, startedConnectingAt: Date())
        // The person's name on the call screen and in Recents (the handle alone is a room code).
        provider.reportCall(with: c.uuid, updated: update(for: c))
    }

    func provider(_ provider: CXProvider, perform action: CXAnswerCallAction) {
        guard let c = calls[action.callUUID] else { return action.fail() }
        c.ringTimer?.invalidate()
        c.ringTimer = nil
        c.answered = true
        if c.test {
            // The test call: answered is enough. It ends at once and joins nothing.
            action.fulfill()
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in self?.ended(c, reason: .remoteEnded) }
            return
        }
        prepareAudio()
        action.fulfill()
        // Accept on the call screen. With calls running natively (NativeCall.swift) the call is
        // joined here and now, so there is sound at once, even on a locked phone; the web app
        // shows it once it's opened. The web app is told either way (held if it isn't loaded yet).
        if !c.inApp {
            NativeCalls.answer(room: c.id, video: c.video)
            emit("answer", ["id": c.id, "at": Date().timeIntervalSince1970 * 1000], keep: true)
        }
    }

    func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        guard let c = calls[action.callUUID] else { return action.fulfill() }
        let askedHere = endingHere.contains(c.uuid)
        let declining = !c.outgoing && !c.answered
        forget(c)
        action.fulfill()
        if askedHere || c.test { return }
        // End on the call screen: a call running natively ends here, whether or not the web app is up.
        if let s = CallSession.current, s.room == c.id { s.leave(reason: "local") }
        if declining, let token = c.token { declined(token: token) }
        // End (or Decline) on the call screen: the web app hangs up that call, if it is in it.
        emit("end", ["id": c.id, "declined": declining, "at": Date().timeIntervalSince1970 * 1000], keep: true)
    }

    func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
        guard let c = calls[action.callUUID] else { return action.fail() }
        action.fulfill()
        guard c.muted != action.isMuted else { return }
        c.muted = action.isMuted
        if let s = CallSession.current, s.room == c.id { s.setMuted(action.isMuted, fromPhone: true) }
        emit("mute", ["id": c.id, "muted": action.isMuted])
    }

    func provider(_ provider: CXProvider, perform action: CXSetHeldCallAction) {
        // Holding isn't offered (supportsHolding is false); another call coming in ends this one.
        action.fail()
    }

    func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
        audioActive = true
        // Calls running natively: their sound starts now (and only now), as with any phone call.
        if NativeCalls.isOn || CallSession.current != nil { CallEngine.shared.callKitActivated(audioSession) }
        emit("audio", ["active": true])
        checkMicrophone(after: 1.0)
    }

    func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
        // Left as it is: the web view may still be using the session.
        audioActive = false
        if NativeCalls.isOn || CallSession.current != nil { CallEngine.shared.callKitDeactivated(audioSession) }
        emit("audio", ["active": false])
    }
}

extension PhoneCalls: PKPushRegistryDelegate {
    func pushRegistry(_ registry: PKPushRegistry, didUpdate pushCredentials: PKPushCredentials, for type: PKPushType) {
        guard type == .voIP else { return }
        let token = pushCredentials.token.map { String(format: "%02x", $0) }.joined()
        voipToken = token
        UserDefaults.standard.set(token, forKey: PhoneCalls.tokenKey)
        emit("token", ["token": token], keep: true)
    }

    func pushRegistry(_ registry: PKPushRegistry, didInvalidatePushTokenFor type: PKPushType) {
        guard type == .voIP else { return }
        emit("token", ["token": NSNull()], keep: true)
    }

    func pushRegistry(_ registry: PKPushRegistry, didReceiveIncomingPushWith payload: PKPushPayload, for type: PKPushType, completion: @escaping () -> Void) {
        guard type == .voIP else { return completion() }
        incomingPush(payload.dictionaryPayload, completion)
    }
}

/** One small request to the server, finished even if the app is in the background (Decline on a locked phone). */
final class CallsRequest {
    private var task: UIBackgroundTaskIdentifier = .invalid

    static func post(_ path: String, _ body: [String: Any]) {
        let request = CallsRequest()
        DispatchQueue.main.async { request.start(path, body) }
    }

    private func start(_ path: String, _ body: [String: Any]) {
        task = UIApplication.shared.beginBackgroundTask(withName: "calls") { self.finish() }
        guard let url = URL(string: SimpaticoServer.origin + path),
              let data = try? JSONSerialization.data(withJSONObject: body) else { return finish() }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = data
        URLSession.shared.dataTask(with: request) { _, _, _ in
            DispatchQueue.main.async { self.finish() }
        }.resume()
    }

    /** Main thread. */
    private func finish() {
        guard task != .invalid else { return }
        UIApplication.shared.endBackgroundTask(task)
        task = .invalid
    }
}

/// Phone app calls, for the web app: `Capacitor.Plugins.SimpaticoCalls` (see lib/phoneCalls.ts).
///   status()     { available, on, token }   available: false where CallKit may not be used
///   setOn({on})  { on, token }              turns it on (VoIP push registration) or off (unregistered)
///   outgoing({id, name, handle, video})     I'm calling: listed as an outgoing call
///   incoming({id, name, handle, video})     I accepted a call in the app: listed as an answered incoming call
///   connected({id, name?, handle?})         the other person joined
///   muted({id, muted})                      mute switched in the app
///   end({id, reason})                       the call is over ("local": I hung up)
/// Events: answer {id} (Accept on the call screen), end {id, declined} (End or Decline there),
/// mute {id, muted}, open {id, name} (a Recents entry tapped: call back), ringing {id},
/// ended {id}, released {id}, audio {active}, token {token}.
@objc(SimpaticoCallsPlugin)
public class SimpaticoCallsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "SimpaticoCallsPlugin"
    public let jsName = "SimpaticoCalls"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setOn", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "outgoing", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "incoming", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "connected", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "muted", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "end", returnType: CAPPluginReturnPromise),
    ]

    override public func load() {
        DispatchQueue.main.async { PhoneCalls.shared.attach(self, webView: self.bridge?.webView) }
    }

    /** The call's id and the room that calls the person back; null if either isn't a room code. */
    private func ids(_ call: CAPPluginCall) -> (String, String)? {
        guard let id = call.getString("id"), PhoneCalls.validCode(id) else { return nil }
        let handle = call.getString("handle").flatMap { PhoneCalls.validCode($0) ? $0 : nil } ?? id
        return (id, handle)
    }

    private func name(_ call: CAPPluginCall) -> String {
        let text = (call.getString("name") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? "Simpatico" : String(text.prefix(60))
    }

    @objc func status(_ call: CAPPluginCall) {
        DispatchQueue.main.async { call.resolve(PhoneCalls.shared.status()) }
    }

    @objc func setOn(_ call: CAPPluginCall) {
        let on = call.getBool("on") ?? false
        DispatchQueue.main.async {
            PhoneCalls.shared.setOn(on)
            call.resolve(PhoneCalls.shared.status())
        }
    }

    @objc func outgoing(_ call: CAPPluginCall) {
        guard let pair = ids(call) else { return call.resolve() }
        let name = self.name(call)
        let video = call.getBool("video") ?? true
        DispatchQueue.main.async {
            PhoneCalls.shared.outgoing(id: pair.0, name: name, handle: pair.1, video: video)
            call.resolve()
        }
    }

    @objc func incoming(_ call: CAPPluginCall) {
        guard let pair = ids(call) else { return call.resolve() }
        let name = self.name(call)
        let video = call.getBool("video") ?? true
        DispatchQueue.main.async {
            PhoneCalls.shared.incomingAnswered(id: pair.0, name: name, handle: pair.1, video: video)
            call.resolve()
        }
    }

    @objc func connected(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), PhoneCalls.validCode(id) else { return call.resolve() }
        let name = call.getString("name").map { String($0.trimmingCharacters(in: .whitespacesAndNewlines).prefix(60)) }
        let handle = call.getString("handle")
        DispatchQueue.main.async {
            PhoneCalls.shared.connected(id: id, name: name, handle: handle)
            call.resolve()
        }
    }

    @objc func muted(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), PhoneCalls.validCode(id) else { return call.resolve() }
        let muted = call.getBool("muted") ?? false
        DispatchQueue.main.async {
            PhoneCalls.shared.muted(id: id, muted: muted)
            call.resolve()
        }
    }

    @objc func end(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), PhoneCalls.validCode(id) else { return call.resolve() }
        let reason = call.getString("reason") ?? "local"
        DispatchQueue.main.async {
            PhoneCalls.shared.end(id: id, reason: reason)
            call.resolve()
        }
    }
}
