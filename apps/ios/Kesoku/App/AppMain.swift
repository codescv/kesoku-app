import Foundation
import UIKit

/// Kesoku iOS entry point. Hosts `@kesoku/client` over
/// `capacitor://localhost` with Keychain `KesokuSecureStore`, `AVSpeechSynthesizer` `KesokuTts`,
/// `PHPickerViewController` `Camera`, `Haptics`, and `kesoku://` URL / Siri App Shortcuts deep
/// links via `UIScene` (`KesokuSceneDelegate`).
@main
final class KesokuAppDelegate: UIResponder, UIApplicationDelegate {
  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    if #available(iOS 17.0, *) {
      KesokuAppShortcuts.updateAppShortcutParameters()
    }
    return true
  }

  func application(
    _ application: UIApplication,
    configurationForConnecting connectingSceneSession: UISceneSession,
    options: UIScene.ConnectionOptions
  ) -> UISceneConfiguration {
    let config = UISceneConfiguration(
      name: "Default Configuration", sessionRole: connectingSceneSession.role)
    config.delegateClass = KesokuSceneDelegate.self
    return config
  }

  func application(
    _ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]
  ) -> Bool {
    KesokuDeepLinkRouter.open(url)
    return true
  }
}
