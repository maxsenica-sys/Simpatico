import Foundation
import UIKit
import StoreKit
import Capacitor

// MARK: - Paid plans (In-App Purchase, StoreKit 2)
//
// Plus, Max and 5 extra hours, bought with the person's Apple account. Off until the server turns
// plans on (PAID_PLANS, server/usage.ts): the web app only asks this plugin anything then, apart
// from handing over purchases StoreKit already has waiting (there are none while plans are off).
//
// The app never decides what was bought: it hands Apple's signed record of each transaction (a
// JWS) to the server, which checks Apple's signature and keeps the plan (server/plans.ts). A
// transaction is finished (StoreKit told it was delivered) only after the server has accepted
// it; until then StoreKit offers it again at every start, so nothing bought can be lost.
//
// Each purchase carries the install's purchase token (appAccountToken): a random UUID the web app
// made and keeps (lib/plans.ts), so Apple's messages to the server about renewals and refunds
// name the install, never the person.
//
// Listening for transactions starts with the app (AppDelegate), as Apple asks: renewals, a
// purchase finished outside the app (Ask to Buy, a payment sorted out in Settings, an offer code)
// and refunds all arrive here, held until the web app takes them.

final class PlanStore {
    static let shared = PlanStore()

    private let lock = NSLock()
    /// Transactions handed to the web app and not finished yet, by id.
    private var held: [UInt64: Transaction] = [:]
    /// Arrived while the app runs, waiting for the web app (pending() gives them).
    private var waiting: [UInt64: [String: Any]] = [:]
    private var listener: Task<Void, Never>?
    weak var plugin: SimpaticoStorePlugin?

    /// From app start: StoreKit's stream of transactions that happen outside a purchase sheet.
    func start() {
        guard listener == nil else { return }
        listener = Task.detached(priority: .utility) {
            for await result in Transaction.updates {
                PlanStore.shared.arrived(result)
            }
        }
    }

    private func arrived(_ result: VerificationResult<Transaction>) {
        let data = record(result)
        keepWaiting(result.unsafePayloadValue.id, data)
        DispatchQueue.main.async { self.plugin?.notifyListeners("transaction", data: data) }
    }

    /// What the web app gets for a transaction: Apple's signed record (the server checks it), and
    /// a few fields to tell transactions apart. The transaction is held to be finished later.
    func record(_ result: VerificationResult<Transaction>) -> [String: Any] {
        let t = result.unsafePayloadValue
        hold(t)
        return ["jws": result.jwsRepresentation, "id": String(t.id), "originalId": String(t.originalID), "productId": t.productID]
    }

    // The lists are touched from StoreKit's tasks and the plugin's calls: always under the lock,
    // and only in these plain (not async) functions.
    private func hold(_ t: Transaction) {
        lock.lock()
        held[t.id] = t
        lock.unlock()
    }

    private func keepWaiting(_ id: UInt64, _ data: [String: Any]) {
        lock.lock()
        waiting[id] = data
        lock.unlock()
    }

    private func take(_ id: UInt64) -> Transaction? {
        lock.lock()
        defer { lock.unlock() }
        waiting.removeValue(forKey: id)
        return held.removeValue(forKey: id)
    }

    private func waitingNow() -> [UInt64: [String: Any]] {
        lock.lock()
        defer { lock.unlock() }
        return waiting
    }

    /// Tells StoreKit a transaction was delivered (the server has it). False if it isn't known.
    func finish(_ id: UInt64) async -> Bool {
        if let t = take(id) {
            await t.finish()
            return true
        }
        for await result in Transaction.unfinished {
            let t = result.unsafePayloadValue
            if t.id == id {
                await t.finish()
                return true
            }
        }
        return false
    }

    /// Everything not finished yet: StoreKit's own list, and what arrived while the app ran.
    func pending() async -> [[String: Any]] {
        var all: [UInt64: [String: Any]] = [:]
        for await result in Transaction.unfinished {
            all[result.unsafePayloadValue.id] = record(result)
        }
        for (id, data) in waitingNow() where all[id] == nil {
            all[id] = data
        }
        return Array(all.values)
    }

    /// The Apple account's subscriptions in force now (and anything not finished yet).
    func entitlements() async -> [[String: Any]] {
        var all: [UInt64: [String: Any]] = [:]
        for await result in Transaction.currentEntitlements {
            all[result.unsafePayloadValue.id] = record(result)
        }
        for data in await pending() {
            if let text = data["id"] as? String, let id = UInt64(text), all[id] == nil { all[id] = data }
        }
        return Array(all.values)
    }

    /// A product as the plans screen shows it: the App Store's own name and price, in the
    /// person's currency and language, and the free trial if this account may still have it.
    static func info(_ p: Product) async -> [String: Any] {
        var data: [String: Any] = [
            "id": p.id,
            "title": p.displayName,
            "description": p.description,
            "price": p.displayPrice,
            "currency": p.priceFormatStyle.currencyCode,
        ]
        if let s = p.subscription {
            data["period"] = period(s.subscriptionPeriod)
            if let offer = s.introductoryOffer {
                data["intro"] = [
                    "period": period(offer.period),
                    "count": offer.periodCount,
                    "free": offer.paymentMode == .freeTrial,
                    "price": offer.displayPrice,
                ] as [String: Any]
                data["introEligible"] = await s.isEligibleForIntroOffer
            }
        }
        return data
    }

    static func period(_ p: Product.SubscriptionPeriod) -> [String: Any] {
        let unit: String
        switch p.unit {
        case .day: unit = "day"
        case .week: unit = "week"
        case .month: unit = "month"
        case .year: unit = "year"
        @unknown default: unit = "month"
        }
        return ["unit": unit, "value": p.value]
    }
}

/// Plans, for the web app: `Capacitor.Plugins.SimpaticoStore` (see lib/plans.ts).
///   products({ ids })        { products: [{ id, title, description, price, currency, period?, intro?, introEligible? }] }
///   purchase({ id, token })  { status: "purchased" | "pending" | "cancelled", transaction? }
///   restore()                Apple account sign-in if needed (AppStore.sync), then { status, transactions }
///   entitlements()           { transactions }: subscriptions in force, and anything unfinished
///   pending()                { transactions } not finished yet
///   finish({ id })           { finished }: once the server has accepted it
///   manage()                 { shown }: Apple's own page to change or cancel a subscription
///   "transaction"            event: one arrived outside a purchase (a renewal, Ask to Buy, a refund)
/// A transaction is { jws, id, originalId, productId }.
@objc(SimpaticoStorePlugin)
public class SimpaticoStorePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "SimpaticoStorePlugin"
    public let jsName = "SimpaticoStore"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "products", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "purchase", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "restore", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "entitlements", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pending", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "finish", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "manage", returnType: CAPPluginReturnPromise),
    ]

    override public func load() {
        PlanStore.shared.plugin = self
    }

    @objc func products(_ call: CAPPluginCall) {
        let ids = call.getArray("ids", String.self) ?? []
        Task {
            do {
                let found = try await Product.products(for: ids)
                var list: [[String: Any]] = []
                for p in found { list.append(await PlanStore.info(p)) }
                call.resolve(["products": list])
            } catch {
                call.reject("Products could not be loaded", "products-failed", error)
            }
        }
    }

    @objc func purchase(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else {
            call.reject("No product", "bad-request")
            return
        }
        let token = call.getString("token").flatMap { UUID(uuidString: $0) }
        Task {
            do {
                guard let product = try await Product.products(for: [id]).first else {
                    call.reject("Unknown product", "unknown-product")
                    return
                }
                var options: Set<Product.PurchaseOption> = []
                if let token = token { options.insert(.appAccountToken(token)) }
                let result: Product.PurchaseResult
                if #available(iOS 17.0, *), let scene = await self.scene() {
                    result = try await product.purchase(confirmIn: scene, options: options)
                } else {
                    result = try await product.purchase(options: options)
                }
                switch result {
                case .success(let verification):
                    call.resolve(["status": "purchased", "transaction": PlanStore.shared.record(verification)])
                case .pending:
                    // Ask to Buy, or a payment to sort out: it arrives later as a "transaction" event.
                    call.resolve(["status": "pending"])
                case .userCancelled:
                    call.resolve(["status": "cancelled"])
                @unknown default:
                    call.resolve(["status": "cancelled"])
                }
            } catch {
                call.reject("Purchase failed", "purchase-failed", error)
            }
        }
    }

    @objc func restore(_ call: CAPPluginCall) {
        Task {
            do {
                try await AppStore.sync()
            } catch StoreKitError.userCancelled {
                call.resolve(["status": "cancelled", "transactions": [] as [Any]])
                return
            } catch {
                call.reject("Restore failed", "restore-failed", error)
                return
            }
            let list = await PlanStore.shared.entitlements()
            call.resolve(["status": "restored", "transactions": list])
        }
    }

    @objc func entitlements(_ call: CAPPluginCall) {
        Task {
            let list = await PlanStore.shared.entitlements()
            call.resolve(["transactions": list])
        }
    }

    @objc func pending(_ call: CAPPluginCall) {
        Task {
            let list = await PlanStore.shared.pending()
            call.resolve(["transactions": list])
        }
    }

    @objc func finish(_ call: CAPPluginCall) {
        guard let text = call.getString("id"), let id = UInt64(text) else {
            call.reject("No transaction", "bad-request")
            return
        }
        Task {
            let done = await PlanStore.shared.finish(id)
            call.resolve(["finished": done])
        }
    }

    @objc func manage(_ call: CAPPluginCall) {
        Task {
            guard let scene = await self.scene() else {
                call.resolve(["shown": false])
                return
            }
            do {
                try await AppStore.showManageSubscriptions(in: scene)
                call.resolve(["shown": true])
            } catch {
                call.resolve(["shown": false])
            }
        }
    }

    /// The window the app's screen is in (for Apple's purchase and subscription sheets).
    private func scene() async -> UIWindowScene? {
        await MainActor.run { self.bridge?.viewController?.view.window?.windowScene }
    }
}
