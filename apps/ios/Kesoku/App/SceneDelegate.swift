import UIKit

/// Window scene delegate for Kesoku, adopting the `UIScene` lifecycle required by the iOS 27 SDK
/// (Xcode 27+) while remaining compatible with iOS 17+.
@MainActor
@objc(KesokuSceneDelegate)
final class KesokuSceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?
  private var controller: KesokuWebViewController?

  func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene else { return }
    VibeDiagnosticLog.shared.installCrashHandler(storageSubdir: "Kesoku")
    let appInfo = AppPlugin.info()
    let version = (appInfo["version"] as? String) ?? AppPlugin.fallbackVersion
    let build = (appInfo["build"] as? String) ?? AppPlugin.fallbackBuild
    VibeDiagnosticLog.shared.log("APP", "Scene willConnect v\(version) (\(build))")
    let controller = KesokuWebViewController()
    self.controller = controller
    let window = UIWindow(windowScene: windowScene)
    window.backgroundColor = KesokuWebViewController.dynamicBackgroundColor
    window.rootViewController = controller
    window.makeKeyAndVisible()
    self.window = window
    for context in connectionOptions.urlContexts {
      controller.open(url: context.url)
    }
  }

  func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
    for context in URLContexts {
      if let controller {
        controller.open(url: context.url)
      } else {
        KesokuDeepLinkRouter.open(context.url)
      }
    }
  }

  func sceneDidBecomeActive(_ scene: UIScene) {
    controller?.syncSafeArea(force: true)
  }
}
