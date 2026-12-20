import UIKit
import MetricKit
import WebKit

// MARK: - Crash reports
// Without any outside crash service: iOS itself tells the app about its crashes, hangs and heavy
// CPU or disk use (MetricKit), usually at the next start, and the app sends a short summary to our
// own server, which writes it to its log as one line (server/crash.ts). A report carries the app's
// version and build, the iOS version, the phone's model, what iOS said ended the app (exception,
// signal, reason) and the code addresses of the stack, with the names and UUIDs of the code they
// are in (turned into function names later with the build's dSYMs: scripts/symbolicate-crash.mjs).
// Never anything said, typed or shown in a conversation. One that can't be sent waits on the phone
// (Application Support/CrashReports) and is tried again at a later start.

/// MetricKit's reports, kept until our server has them. Work happens on one queue of its own.
final class CrashReports: NSObject, MXMetricManagerSubscriber {
    static let shared = CrashReports()

    private let queue = DispatchQueue(label: "app.simpatico.crash-reports", qos: .utility)
    /// A send is going: the next one waits for it (the same report is never sent twice at once).
    private var sending = false
    /// The web view's page ended this many times since the app started (a page that keeps
    /// ending is reported a few times, not in a loop).
    private var webReports = 0

    private static let maxFrames = 64
    private static let maxKept = 20
    private static let keepFor: TimeInterval = 30 * 86_400

    /// At launch (AppDelegate): ask iOS for reports, and send any still waiting from before.
    func start() {
        MXMetricManager.shared.add(self)
        queue.asyncAfter(deadline: .now() + 8) { self.sendWaiting() }
    }

    // MARK: MetricKit

    func didReceive(_ payloads: [MXDiagnosticPayload]) {
        queue.async {
            for payload in payloads {
                let span = (payload.timeStampBegin, payload.timeStampEnd)
                for d in payload.crashDiagnostics ?? [] { self.keep(self.crash(d), span) }
                for d in payload.hangDiagnostics ?? [] { self.keep(self.hang(d), span) }
                for d in payload.cpuExceptionDiagnostics ?? [] { self.keep(self.cpu(d), span) }
                for d in payload.diskWriteExceptionDiagnostics ?? [] { self.keep(self.disk(d), span) }
                if #available(iOS 16.0, *) {
                    for d in payload.appLaunchDiagnostics ?? [] { self.keep(self.launch(d), span) }
                }
            }
            self.sendWaiting()
        }
    }

    private func crash(_ d: MXCrashDiagnostic) -> [String: Any] {
        var r = base(d, kind: "crash")
        var exc: [String: Any] = [:]
        if let v = d.exceptionType { exc["type"] = v.intValue }
        if let v = d.exceptionCode { exc["code"] = v.intValue }
        if let v = d.signal { exc["signal"] = v.intValue }
        // An Objective-C exception: its class and name only. Its message is left out, because it
        // can quote whatever the code was working on.
        if #available(iOS 17.0, *), let reason = d.exceptionReason {
            exc["name"] = reason.exceptionName
            exc["cls"] = reason.className
        }
        if !exc.isEmpty { r["exc"] = exc }
        if let reason = d.terminationReason { r["reason"] = String(reason.prefix(300)) }
        addStack(d.callStackTree, to: &r)
        return r
    }

    private func hang(_ d: MXHangDiagnostic) -> [String: Any] {
        var r = base(d, kind: "hang")
        r["secs"] = d.hangDuration.converted(to: .seconds).value
        addStack(d.callStackTree, to: &r)
        return r
    }

    private func cpu(_ d: MXCPUExceptionDiagnostic) -> [String: Any] {
        var r = base(d, kind: "cpu")
        r["cpu"] = d.totalCPUTime.converted(to: .seconds).value
        r["secs"] = d.totalSampledTime.converted(to: .seconds).value
        addStack(d.callStackTree, to: &r)
        return r
    }

    private func disk(_ d: MXDiskWriteExceptionDiagnostic) -> [String: Any] {
        var r = base(d, kind: "disk")
        r["writes"] = d.totalWritesCaused.converted(to: .megabytes).value
        addStack(d.callStackTree, to: &r)
        return r
    }

    @available(iOS 16.0, *)
    private func launch(_ d: MXAppLaunchDiagnostic) -> [String: Any] {
        var r = base(d, kind: "launch")
        r["secs"] = d.launchDuration.converted(to: .seconds).value
        addStack(d.callStackTree, to: &r)
        return r
    }

    /// The version that had the problem (it may be the one before an update), as iOS recorded it.
    private func base(_ d: MXDiagnostic, kind: String) -> [String: Any] {
        let meta = d.metaData
        return [
            "v": 1,
            "kind": kind,
            "app": d.applicationVersion,
            "build": meta.applicationBuildVersion,
            "os": meta.osVersion,
            "model": meta.deviceType,
            "arch": meta.platformArchitecture,
            "tf": Bundle.main.appStoreReceiptURL?.lastPathComponent == "sandboxReceipt",
        ]
    }

    /// The stack, compact: each binary once ([name, UUID]), then frames ([binary, offset into its
    /// code, address]). For a crash, the thread that crashed; for a hang or heavy use (a tree of
    /// samples), the path taken most often. Cut to `maxFrames`.
    private func addStack(_ tree: MXCallStackTree, to r: inout [String: Any]) {
        guard let json = try? JSONSerialization.jsonObject(with: tree.jsonRepresentation()) as? [String: Any],
              let stacks = json["callStacks"] as? [[String: Any]], !stacks.isEmpty else { return }
        r["threads"] = stacks.count
        let stack = stacks.first(where: { ($0["threadAttributed"] as? Bool) == true }) ?? stacks[0]
        var level = stack["callStackRootFrames"] as? [[String: Any]] ?? []
        var bins: [[String]] = []
        var index: [String: Int] = [:]
        var frames: [[Int64]] = []
        while let frame = heaviest(level), frames.count < CrashReports.maxFrames {
            let name = frame["binaryName"] as? String ?? "?"
            let uuid = frame["binaryUUID"] as? String ?? ""
            let key = name + "|" + uuid
            let i: Int
            if let known = index[key] {
                i = known
            } else if bins.count < 40 {
                i = bins.count
                index[key] = i
                bins.append([name, uuid])
            } else {
                break
            }
            let offset = (frame["offsetIntoBinaryTextSegment"] as? NSNumber)?.int64Value ?? 0
            let address = (frame["address"] as? NSNumber)?.int64Value ?? 0
            frames.append([Int64(i), offset, address])
            level = frame["subFrames"] as? [[String: Any]] ?? []
        }
        if !frames.isEmpty {
            r["bins"] = bins
            r["frames"] = frames
        }
    }

    private func heaviest(_ frames: [[String: Any]]) -> [String: Any]? {
        frames.max { (($0["sampleCount"] as? NSNumber)?.intValue ?? 0) < (($1["sampleCount"] as? NSNumber)?.intValue ?? 0) }
    }

    // MARK: The web view's page ended

    /// iOS stopped the web view's page (usually for memory). Capacitor loads it again; this
    /// reports it.
    @MainActor
    func webContentEnded(_ webView: WKWebView) {
        guard webReports < 3 else { return }
        webReports += 1
        var r = current(kind: "webview")
        r["fg"] = UIApplication.shared.applicationState == .active
        if #available(iOS 15.0, *) { r["call"] = webView.microphoneCaptureState != .none }
        queue.async {
            self.keep(r, nil)
            self.sendWaiting()
        }
    }

    /// This app, now (for what MetricKit doesn't report).
    @MainActor
    private func current(kind: String) -> [String: Any] {
        let info = Bundle.main.infoDictionary ?? [:]
        var system = utsname()
        uname(&system)
        let model = withUnsafeBytes(of: &system.machine) { raw in
            String(decoding: raw.prefix(while: { $0 != 0 }), as: UTF8.self)
        }
        return [
            "v": 1,
            "kind": kind,
            "app": info["CFBundleShortVersionString"] as? String ?? "?",
            "build": info["CFBundleVersion"] as? String ?? "?",
            "os": "iOS " + UIDevice.current.systemVersion,
            "model": model,
            "tf": Bundle.main.appStoreReceiptURL?.lastPathComponent == "sandboxReceipt",
        ]
    }

    // MARK: Kept on the phone until sent

    private lazy var folder: URL? = {
        guard let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else { return nil }
        let dir = base.appendingPathComponent("CrashReports", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()

    /// A random ID for this phone's reports, so the server can limit how many one phone sends.
    /// Made here, used for nothing else.
    private lazy var reporter: String = {
        let key = "diag.id"
        if let id = UserDefaults.standard.string(forKey: key) { return id }
        let id = UUID().uuidString.lowercased()
        UserDefaults.standard.set(id, forKey: key)
        return id
    }()

    private static let iso: ISO8601DateFormatter = ISO8601DateFormatter()

    private func keep(_ report: [String: Any], _ span: (Date, Date)?) {
        guard let folder = folder else { return }
        var r = report
        let now = Date()
        r["from"] = CrashReports.iso.string(from: span?.0 ?? now)
        r["to"] = CrashReports.iso.string(from: span?.1 ?? now)
        guard JSONSerialization.isValidJSONObject(r), let data = try? JSONSerialization.data(withJSONObject: r) else { return }
        let name = String(format: "%.0f-", now.timeIntervalSince1970 * 1000) + UUID().uuidString + ".json"
        try? data.write(to: folder.appendingPathComponent(name), options: .atomic)
        tidy()
    }

    /// Waiting reports, oldest first; the oldest go when there are too many or they are too old.
    private func waiting() -> [URL] {
        guard let folder = folder,
              let all = try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.creationDateKey]) else { return [] }
        return all.filter { $0.pathExtension == "json" }.sorted { $0.lastPathComponent < $1.lastPathComponent }
    }

    private func tidy() {
        var files = waiting()
        let now = Date()
        files.removeAll { file in
            let made = (try? file.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? now
            guard now.timeIntervalSince(made) > CrashReports.keepFor else { return false }
            try? FileManager.default.removeItem(at: file)
            return true
        }
        while files.count > CrashReports.maxKept {
            try? FileManager.default.removeItem(at: files.removeFirst())
        }
    }

    /// Sends the waiting reports one at a time. Stops at the first that can't be sent now (no
    /// network, or the server asks to wait); those are tried again at a later start. On `queue`.
    private func sendWaiting() {
        guard !sending else { return }
        tidy()
        guard let file = waiting().first else { return }
        guard let url = URL(string: SimpaticoServer.origin + "/api/diag/crash"),
              let data = try? Data(contentsOf: file),
              var report = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            try? FileManager.default.removeItem(at: file)
            sendWaiting()
            return
        }
        report["id"] = reporter
        guard let body = try? JSONSerialization.data(withJSONObject: report) else {
            try? FileManager.default.removeItem(at: file)
            sendWaiting()
            return
        }
        sending = true
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 20
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        URLSession.shared.dataTask(with: request) { _, response, _ in
            self.queue.async {
                self.sending = false
                let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                // Taken (or one the server will never take): done with it. Anything else: later.
                guard (200..<300).contains(status) || status == 400 || status == 413 else { return }
                try? FileManager.default.removeItem(at: file)
                self.sendWaiting()
            }
        }.resume()
    }
}

/// Stands in front of Capacitor's navigation delegate, which can't be replaced (it is made inside
/// CAPBridgeViewController.loadView), to hear when iOS stops the web view's page. Everything else
/// goes straight to Capacitor's, which also loads the page again as before.
final class WebProcessWatch: NSObject {
    private weak var inner: WKNavigationDelegate?

    init(_ inner: WKNavigationDelegate) {
        self.inner = inner
        super.init()
    }

    override func responds(to aSelector: Selector!) -> Bool {
        super.responds(to: aSelector) || (inner?.responds(to: aSelector) ?? false)
    }

    override func forwardingTarget(for aSelector: Selector!) -> Any? {
        if let inner = inner, inner.responds(to: aSelector) { return inner }
        return super.forwardingTarget(for: aSelector)
    }
}

extension WebProcessWatch: WKNavigationDelegate {
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        CrashReports.shared.webContentEnded(webView)
        if let inner = inner, inner.responds(to: #selector(WKNavigationDelegate.webViewWebContentProcessDidTerminate(_:))) {
            inner.webViewWebContentProcessDidTerminate?(webView)
        } else {
            webView.reload()
        }
    }
}
