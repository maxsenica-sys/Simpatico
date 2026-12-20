import UIKit
import AVFoundation
import Capacitor
import UserNotifications
import WebKit

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // Simpatico is a video-call app: play the other person through the loudspeaker (not the
        // earpiece), allow Bluetooth headsets, and use the voice-chat mode, which is what makes
        // iOS offer microphone modes such as Voice Isolation for this app.
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playAndRecord, mode: .videoChat, options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP])
        // Without this iOS silences the tap feel (haptics) whenever the microphone is on, so the
        // buttons of a call, End included, would give none.
        try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
        // Notifications ("Ezgi is waiting for you", a call ringing): taps and the answer buttons
        // come to this class (see the extension below). Both must be in place before launch
        // ends, because the app can be started by a tap on a notification or one of its buttons.
        UNUserNotificationCenter.current().delegate = self
        NotifyLabels.registerCategories()
        // "Phone app calls" (PhoneCalls.swift): on by default (the web app turns it on), off if the
        // person turned it off on the Me page, never in mainland China.
        // On, it must be ready before launch ends: a VoIP push for a call may be what started the app.
        PhoneCalls.shared.start()
        // Crash reports (CrashReports.swift): iOS hands over what went wrong last time, usually now.
        CrashReports.shared.start()
        // Paid plans (Plans.swift): StoreKit's purchases and renewals are listened for from the start.
        PlanStore.shared.start()
        return true
    }

    // The phone's push service gave this app its address (asked for in SimpaticoNotifyPlugin.register).
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        DeviceToken.shared.arrived(deviceToken.map { String(format: "%02x", $0) }.joined())
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        DeviceToken.shared.failed()
    }

    func applicationWillResignActive(_ application: UIApplication) {
        // Sent when the application is about to move from active to inactive state. This can occur for certain types of temporary interruptions (such as an incoming phone call or SMS message) or when the user quits the application and it begins the transition to the background state.
        // Use this method to pause ongoing tasks, disable timers, and invalidate graphics rendering callbacks. Games should use this method to pause the game.
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        // Use this method to release shared resources, save user data, invalidate timers, and store enough application state information to restore your application to its current state in case it is terminated later.
        // If your application supports background execution, this method is called instead of applicationWillTerminate: when the user quits.
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        // Called as part of the transition from the background to the active state; here you can undo many of the changes made on entering the background.
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        // Restart any tasks that were paused (or not yet started) while the application was inactive. If the application was previously in the background, optionally refresh the user interface.
    }

    func applicationWillTerminate(_ application: UIApplication) {
        // Called when the application is about to terminate. Save data if appropriate. See also applicationDidEnterBackground:.
    }

    func application(_ application: UIApplication,
                     configurationForConnecting connectingSceneSession: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration",
                                          sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}

// MARK: - Simpatico native additions
// Kept in this file so they are part of the app target without editing the Xcode project.

/// The app's main screen: Capacitor's web view (loading the Simpatico web app) plus our plugins.
class MainViewController: CAPBridgeViewController {
    private var backgroundObserver: NSObjectProtocol?
    /// Hears when iOS stops the web view's page (CrashReports.swift); the web view holds it weakly.
    private var processWatch: WebProcessWatch?

    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(VoiceFocusPlugin())
        bridge?.registerPluginInstance(SimpaticoNotifyPlugin())
        bridge?.registerPluginInstance(SimpaticoCallsPlugin())
        bridge?.registerPluginInstance(SimpaticoHapticsPlugin())
        bridge?.registerPluginInstance(SimpaticoRTCPlugin())
        bridge?.registerPluginInstance(SimpaticoStorePlugin())
        // Capacitor would otherwise answer notifications itself (and do nothing with them). It is
        // told not to in capacitor.config.ts (ios.handleApplicationNotifications); this makes sure.
        UNUserNotificationCenter.current().delegate = UIApplication.shared.delegate as? UNUserNotificationCenterDelegate
        // iOS can stop the web view's page (usually for memory). Capacitor loads it again; this
        // also sends a crash report saying so. Put in front of Capacitor's own delegate, which
        // still answers everything else.
        if let web = bridge?.webView, let capacitor = web.navigationDelegate {
            let watch = WebProcessWatch(capacitor)
            processWatch = watch
            web.navigationDelegate = watch
        }
        // A call carries on as voice only when you leave the app (the "audio" background mode in
        // Info.plist allows it). iOS pauses the camera itself; make sure the microphone is not
        // paused with it: keep the audio session active and un-mute the web view's microphone if
        // the system muted it on the way out.
        backgroundObserver = NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            self?.unmutes = 0
            self?.keepMicrophoneLive()
            for after in [1.0, 4.5, 8.0, 15.0] {
                DispatchQueue.main.asyncAfter(deadline: .now() + after) { self?.keepMicrophoneLive() }
            }
        }
        // iOS can mute it again a few seconds later (seen in calls: about 4 s after leaving the
        // app), so also answer every change as it happens, not only at set times.
        if #available(iOS 15.0, *), let web = bridge?.webView {
            micObservation = web.observe(\.microphoneCaptureState, options: [.new]) { [weak self] _, _ in
                DispatchQueue.main.async { self?.keepMicrophoneLive() }
            }
        }
    }

    private var micObservation: NSKeyValueObservation?
    // How many times the microphone was switched back on since leaving the app: a limit, so this
    // can never fight iOS in a loop.
    private var unmutes = 0

    private func keepMicrophoneLive() {
        guard UIApplication.shared.applicationState != .active, let web = bridge?.webView else { return }
        if #available(iOS 15.0, *) {
            // Only during a call (the page has the microphone); otherwise there is nothing to keep.
            guard web.microphoneCaptureState != .none else { return }
            // A call with the phone's own call system (PhoneCalls.swift, "Phone app calls", when it
            // is on) keeps the audio going itself, and must be the one to activate it.
            if !PhoneCalls.shared.hasCall { try? AVAudioSession.sharedInstance().setActive(true) }
            if web.microphoneCaptureState == .muted, unmutes < 40 {
                unmutes += 1
                web.setMicrophoneCaptureState(.active, completionHandler: nil)
            }
        }
    }

    deinit {
        if let o = backgroundObserver { NotificationCenter.default.removeObserver(o) }
        micObservation?.invalidate()
    }
}

/// The feel of a tap (lib/haptics.ts): a light knock for a button, a tick for a choice, a firmer
/// one for something that matters and the firmest for ending a call or a conversation.
public class SimpaticoHapticsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "SimpaticoHapticsPlugin"
    public let jsName = "SimpaticoHaptics"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "tap", returnType: CAPPluginReturnPromise),
    ]
    private let light = UIImpactFeedbackGenerator(style: .light)
    private let firm = UIImpactFeedbackGenerator(style: .medium)
    private let end = UIImpactFeedbackGenerator(style: .rigid)
    private let select = UISelectionFeedbackGenerator()

    @objc func tap(_ call: CAPPluginCall) {
        let kind = call.getString("kind") ?? "light"
        DispatchQueue.main.async {
            switch kind {
            case "select": self.select.selectionChanged(); self.select.prepare()
            case "firm": self.firm.impactOccurred(); self.firm.prepare()
            case "end": self.end.impactOccurred(intensity: 1.0); self.end.prepare()
            default: self.light.impactOccurred(intensity: 0.8); self.light.prepare()
            }
        }
        call.resolve()
    }
}

/// "Voice focus" on iPhone: opens the system microphone-mode picker, where people choose
/// Voice Isolation so only the voice nearest the phone is picked up (and captioned).
/// Web: `Capacitor.Plugins.VoiceFocus.showMicModes()` / `.status()` (see lib/native.ts).
@objc(VoiceFocusPlugin)
public class VoiceFocusPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "VoiceFocusPlugin"
    public let jsName = "VoiceFocus"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "showMicModes", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
    ]

    @objc func showMicModes(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if #available(iOS 15.0, *) {
                AVCaptureDevice.showSystemUserInterface(.microphoneModes)
                call.resolve(["shown": true])
            } else {
                call.resolve(["shown": false])
            }
        }
    }

    @objc func status(_ call: CAPPluginCall) {
        if #available(iOS 15.0, *) {
            let mode: String
            switch AVCaptureDevice.preferredMicrophoneMode {
            case .voiceIsolation: mode = "voiceIsolation"
            case .wideSpectrum: mode = "wideSpectrum"
            default: mode = "standard"
            }
            call.resolve(["mode": mode, "available": true])
        } else {
            call.resolve(["mode": "standard", "available": false])
        }
    }
}

// MARK: - Notifications
// A web view cannot receive Web Push, so the app registers with the phone's own push service and
// the web app passes the device token on to the server (lib/push.ts, server/apns.ts). The server
// sends two kinds of notification, told apart by their category:
//   CALL  someone is calling: three answers. Accept opens the app on that call; "Call you back
//         soon" and "Can't talk" tell the caller so without opening the app.
//   WAIT  someone is waiting (or a note from the app itself): a tap opens the app there.
//   ASK   "Are you free?" instead of a call: three answers, all sent without opening the app;
//         a tap on the notification itself opens the app, which shows the question.

/// Where the app lives: the address the web view loads. Read from the app's own copy of
/// mobile/capacitor.config.ts (capacitor.config.json, written by `npx cap sync`), so the two
/// can never differ; the address below is only used if that file can't be read.
enum SimpaticoServer {
    static let origin: String = {
        if let file = Bundle.main.url(forResource: "capacitor.config", withExtension: "json"),
           let data = try? Data(contentsOf: file),
           let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
           let server = json["server"] as? [String: Any],
           let text = server["url"] as? String,
           let url = URL(string: text), let scheme = url.scheme, let host = url.host {
            if let port = url.port { return "\(scheme)://\(host):\(port)" }
            return "\(scheme)://\(host)"
        }
        return "https://simpaticocalls.com"
    }()
}

/// The answers on a ringing call's notification, and the words on them. The web app sends the
/// words in the person's language (setLabels); until then, and on a first launch, English.
enum NotifyLabels {
    static let accept = "accept"
    static let soon = "soon"
    static let busy = "busy"

    static func save(accept: String?, soon: String?, busy: String?, askYes: String? = nil, askLater: String? = nil, askNo: String? = nil) {
        let defaults = UserDefaults.standard
        let words: [(String, String?)] = [("notify.accept", accept), ("notify.soon", soon), ("notify.busy", busy), ("notify.ask.yes", askYes), ("notify.ask.later", askLater), ("notify.ask.no", askNo)]
        for (key, value) in words {
            guard let text = value?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { continue }
            defaults.set(String(text.prefix(40)), forKey: key)
        }
        registerCategories()
    }

    static func registerCategories() {
        let defaults = UserDefaults.standard
        // Accept opens the app. The other two are sent from the background, also from a locked phone.
        let acceptAction = UNNotificationAction(identifier: accept, title: defaults.string(forKey: "notify.accept") ?? "Accept", options: [.foreground])
        let soonAction = UNNotificationAction(identifier: soon, title: defaults.string(forKey: "notify.soon") ?? "Call you back soon", options: [])
        let busyAction = UNNotificationAction(identifier: busy, title: defaults.string(forKey: "notify.busy") ?? "Can't talk", options: [.destructive])
        let call = UNNotificationCategory(identifier: "CALL", actions: [acceptAction, soonAction, busyAction], intentIdentifiers: [], options: [])
        let wait = UNNotificationCategory(identifier: "WAIT", actions: [], intentIdentifiers: [], options: [])
        UNUserNotificationCenter.current().setNotificationCategories([call, wait, AskAnswer.category()])
    }
}

/// "Are you free?" (server/ask.ts): the three answers on the question's notification ("ASK").
/// None of them opens the app: the answer is sent from the background, also from a locked phone.
enum AskAnswer {
    /// The button's id is the answer the server takes ("yes", "later", "no").
    static let replies = ["yes", "later", "no"]

    static func category() -> UNNotificationCategory {
        let defaults = UserDefaults.standard
        let english = ["yes": "Yes, call me", "later": "In 10 minutes", "no": "Not now"]
        let actions = replies.map { reply in
            UNNotificationAction(identifier: "ask.\(reply)", title: defaults.string(forKey: "notify.ask.\(reply)") ?? english[reply]!, options: [])
        }
        return UNNotificationCategory(identifier: "ASK", actions: actions, intentIdentifiers: [], options: [])
    }

    /// The answer a button stands for, or nil for anything else.
    static func reply(for action: String) -> String? {
        guard action.hasPrefix("ask.") else { return nil }
        let reply = String(action.dropFirst(4))
        return replies.contains(reply) ? reply : nil
    }
}

/// This app's address at the phone's push service (hex). The phone hands it over some time after
/// it is asked for, so whoever asks waits here; the last one known is kept between launches.
/// Used on the main thread only.
final class DeviceToken {
    static let shared = DeviceToken()
    private static let key = "notify.token"
    private(set) var value: String? = UserDefaults.standard.string(forKey: DeviceToken.key)
    private var waiting: [(String?) -> Void] = []

    /// Ask the phone for the token. `reply` is called once: with the token, or with nil if the
    /// phone refuses (no network yet, or a build without the push entitlement).
    func request(_ reply: @escaping (String?) -> Void) {
        let ask = Ask(reply)
        waiting.append(ask.answer)
        UIApplication.shared.registerForRemoteNotifications()
        // The phone usually answers at once. If it stays silent, go on with the last one known.
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { ask.answer(self.value) }
    }

    func arrived(_ token: String) {
        value = token
        UserDefaults.standard.set(token, forKey: DeviceToken.key)
        settle(token)
    }

    func failed() {
        settle(nil)
    }

    private func settle(_ token: String?) {
        let all = waiting
        waiting = []
        for answer in all { answer(token) }
    }

    /// One question, answered once (by the phone or by the wait running out, whichever is first).
    private final class Ask {
        private var reply: ((String?) -> Void)?
        init(_ reply: @escaping (String?) -> Void) { self.reply = reply }
        func answer(_ token: String?) {
            guard let reply = reply else { return }
            self.reply = nil
            reply(token)
        }
    }
}

/// "Call you back soon" / "Can't talk" pressed on a notification: tell the server, which tells
/// the caller (POST /api/ring/reply with the one-time token the notification carried). The app
/// is not opened for this; iOS runs it in the background for a moment, so the request is made
/// inside a background task and iOS is told when it is done.
final class RingAnswer {
    private var task: UIBackgroundTaskIdentifier = .invalid
    private var done: (() -> Void)?

    /// `path`: where the answer goes; "Are you free?" answers go to /api/ask/reply the same way.
    static func send(token: String, reply: String, path: String = "/api/ring/reply", done: @escaping () -> Void) {
        let answer = RingAnswer()
        answer.done = done
        DispatchQueue.main.async { answer.start(token: token, reply: reply, path: path) }
    }

    private func start(token: String, reply: String, path: String) {
        task = UIApplication.shared.beginBackgroundTask(withName: "ring-answer") { self.finish() }
        guard let url = URL(string: SimpaticoServer.origin + path),
              let body = try? JSONSerialization.data(withJSONObject: ["token": token, "reply": reply]) else {
            finish()
            return
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        URLSession.shared.dataTask(with: request) { _, _, _ in
            DispatchQueue.main.async { self.finish() }
        }.resume()
    }

    /// Main thread; only the first call does anything.
    private func finish() {
        guard let done = done else { return }
        self.done = nil
        done()
        if task != .invalid {
            UIApplication.shared.endBackgroundTask(task)
            task = .invalid
        }
    }
}

extension AppDelegate: UNUserNotificationCenterDelegate {
    /// A notification arrives while the app is in front: no banner. The app itself shows the
    /// incoming call (or who is waiting) there.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([])
    }

    /// A notification was tapped, or one of its answers.
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo
        let action = response.actionIdentifier
        // An answer to "Are you free?": sent in the background, like a call's quick answers.
        if let reply = AskAnswer.reply(for: action) {
            if let token = info["token"] as? String {
                RingAnswer.send(token: token, reply: reply, path: "/api/ask/reply", done: completionHandler)
            } else {
                completionHandler()
            }
            return
        }
        if action == NotifyLabels.soon || action == NotifyLabels.busy {
            if let token = info["token"] as? String {
                RingAnswer.send(token: token, reply: action, done: completionHandler)
            } else {
                completionHandler()
            }
            return
        }
        // A tap on the notification itself, or Accept: show that call. (Swiped away: nothing.)
        if action == UNNotificationDefaultActionIdentifier || action == NotifyLabels.accept, let url = info["url"] as? String {
            DispatchQueue.main.async { SimpaticoNotifyPlugin.open(url) }
        }
        completionHandler()
    }
}

/// Notifications, for the web app: `Capacitor.Plugins.SimpaticoNotify` (see lib/native.ts).
///   register()   asks the person if they haven't been asked, then resolves { granted, token }
///   status()     { permission: "granted" | "denied" | "default", token } without asking
///   setLabels()  the words on a call's answers (and on "Are you free?"'s), in the person's language
///   notify()     a notification from the app itself, now (seen only while the app isn't in front)
///   openSettings()  opens Simpatico's page in the Settings app (to allow notifications there)
///   "open"       event { url, at }: a notification was tapped; the web app goes to that page
@objc(SimpaticoNotifyPlugin)
public class SimpaticoNotifyPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "SimpaticoNotifyPlugin"
    public let jsName = "SimpaticoNotify"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "register", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setLabels", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "notify", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openSettings", returnType: CAPPluginReturnPromise),
    ]

    private static weak var current: SimpaticoNotifyPlugin?
    /// A tap that started the app, from before the web view existed.
    private static var tapped: [String: Any]?

    override public func load() {
        SimpaticoNotifyPlugin.current = self
        if let data = SimpaticoNotifyPlugin.tapped {
            SimpaticoNotifyPlugin.tapped = nil
            notifyListeners("open", data: data, retainUntilConsumed: true)
        }
    }

    /// Show this page of the app (a path such as /r/abc). Handed to the web app, which is kept
    /// waiting for nothing: if the page isn't loaded yet (the tap started the app), the event is
    /// held until the page listens. `at` lets the page drop a tap that waited too long. Main thread.
    static func open(_ url: String) {
        guard url.hasPrefix("/"), !url.hasPrefix("//") else { return }
        let data: [String: Any] = ["url": url, "at": Date().timeIntervalSince1970 * 1000]
        if let plugin = current {
            plugin.notifyListeners("open", data: data, retainUntilConsumed: true)
        } else {
            tapped = data
        }
    }

    private static func orNull(_ text: String?) -> Any {
        if let text = text { return text }
        return NSNull()
    }

    @objc func register(_ call: CAPPluginCall) {
        // Asks only the first time; afterwards this just reports what the person chose.
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { granted, _ in
            DispatchQueue.main.async {
                guard granted else {
                    call.resolve(["granted": false, "token": NSNull()])
                    return
                }
                DeviceToken.shared.request { token in
                    call.resolve(["granted": true, "token": SimpaticoNotifyPlugin.orNull(token)])
                }
            }
        }
    }

    @objc func status(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            let permission: String
            switch settings.authorizationStatus {
            case .authorized, .provisional, .ephemeral: permission = "granted"
            case .denied: permission = "denied"
            default: permission = "default"
            }
            DispatchQueue.main.async {
                call.resolve(["permission": permission, "token": SimpaticoNotifyPlugin.orNull(DeviceToken.shared.value)])
            }
        }
    }

    /// Simpatico's own page in the Settings app, where notifications that were turned down can be
    /// allowed (the Me page's "Open Settings").
    @objc func openSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let url = URL(string: UIApplication.openSettingsURLString) else {
                call.resolve(["opened": false])
                return
            }
            UIApplication.shared.open(url) { opened in call.resolve(["opened": opened]) }
        }
    }

    @objc func setLabels(_ call: CAPPluginCall) {
        NotifyLabels.save(accept: call.getString("accept"), soon: call.getString("soon"), busy: call.getString("busy"),
                          askYes: call.getString("askYes"), askLater: call.getString("askLater"), askNo: call.getString("askNo"))
        call.resolve()
    }

    @objc func notify(_ call: CAPPluginCall) {
        guard let body = call.getString("body"), !body.isEmpty else {
            call.resolve()
            return
        }
        let content = UNMutableNotificationContent()
        content.title = "Simpatico"
        content.body = body
        content.sound = .default
        if let url = call.getString("url") { content.userInfo = ["url": url] }
        // The same name each time: a newer note takes the place of the one before.
        let request = UNNotificationRequest(identifier: "call-status", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request) { _ in call.resolve() }
    }
}
