import UIKit
import Capacitor

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        // Our own screen class (AppDelegate.swift): Capacitor's web view plus the microphone-mode
        // plugin and the keep-the-microphone-live-in-the-background code. The plain
        // CAPBridgeViewController would leave both out.
        window?.rootViewController = MainViewController()
        window?.makeKeyAndVisible()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
        // Started by a tap on a Simpatico call in the Phone app's Recents (PhoneCalls.swift): call back.
        for activity in connectionOptions.userActivities { _ = PhoneCalls.shared.open(activity) }
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func windowScene(_ windowScene: UIWindowScene, didUpdate previousCoordinateSpace: UICoordinateSpace, interfaceOrientation previousInterfaceOrientation: UIInterfaceOrientation, traitCollection previousTraitCollection: UITraitCollection) {
        // The window turned (or, on iPad, was resized: Split View, Slide Over, Stage Manager): the
        // camera's pictures follow the screen's new way up (NativeCall.swift, LocalCamera).
        NotificationCenter.default.post(name: LocalCamera.screenChanged, object: nil)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        // A Simpatico call in the Phone app's Recents was tapped (PhoneCalls.swift): call back.
        if PhoneCalls.shared.open(userActivity) { return }
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}
