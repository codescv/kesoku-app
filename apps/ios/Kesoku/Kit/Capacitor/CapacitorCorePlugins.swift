import Foundation
import UIKit
import WebKit

/// Coordinates `kesoku://` URL delivery from cold launch, `UIApplicationDelegate.open(_:)`, and
/// Siri / Spotlight / Action Button `AppIntents` (`ModeShortcuts.swift`).
@MainActor
public enum KesokuDeepLinkRouter {
  private static weak var activeAppPlugin: AppPlugin?
  private static var pendingURLs: [URL] = []

  public static func bind(appPlugin: AppPlugin?) {
    activeAppPlugin = appPlugin
    guard let appPlugin else { return }
    let queued = pendingURLs
    pendingURLs.removeAll()
    for url in queued {
      appPlugin.handleOpenURL(url)
    }
  }

  public static func open(_ url: URL) {
    if let activeAppPlugin {
      activeAppPlugin.handleOpenURL(url)
    } else {
      pendingURLs.append(url)
    }
  }
}

/// `@capacitor/app`: metadata (`Kesoku`, `dev.kesoku.app`, `0.1.67` / `69`),
/// lifecycle events (`appStateChange`, `pause`, `resume`), and `kesoku://` deep links
/// (`getLaunchUrl`
/// + `appUrlOpen`).
@MainActor
public final class AppPlugin: CapacitorPlugin {
  public static let appName = "Kesoku"
  public static let defaultBundleId = "dev.kesoku.app"
  public static let fallbackVersion = "0.1.67"
  public static let fallbackBuild = "69"

  public var launchURL: URL?
  private var observers: [NSObjectProtocol] = []

  public init() {
    super.init(pluginId: "App")
  }

  public func invalidate() {
    observers.forEach { NotificationCenter.default.removeObserver($0) }
    observers.removeAll()
  }

  public override var promiseMethods: [String] {
    [
      "exitApp", "getAppLanguage", "getInfo", "getLaunchUrl", "getState", "minimizeApp",
      "toggleBackButtonHandler",
    ]
  }

  public static func info(bundle: Bundle = .main) -> [String: Any] {
    let urlTypes = bundle.infoDictionary?["CFBundleURLTypes"] as? [[String: Any]] ?? []
    let isApp = urlTypes.contains {
      ($0["CFBundleURLSchemes"] as? [String])?.contains("kesoku") == true
    }
    let dict = isApp ? (bundle.infoDictionary ?? [:]) : [:]
    func value(_ key: String, _ fallback: String) -> String {
      guard let v = dict[key] as? String, !v.isEmpty, !v.hasPrefix("$(") else { return fallback }
      return v
    }
    return [
      "name": value("CFBundleDisplayName", appName),
      "id": (isApp ? bundle.bundleIdentifier : nil) ?? defaultBundleId,
      "build": value("CFBundleVersion", fallbackBuild),
      "version": value("CFBundleShortVersionString", fallbackVersion),
    ]
  }

  public override func load() {
    let center = NotificationCenter.default
    observers.append(
      center.addObserver(
        forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        self?.notifyListeners("appStateChange", data: ["isActive": true])
        self?.notifyListeners("resume", data: [:])
      })
    observers.append(
      center.addObserver(
        forName: UIApplication.willResignActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        self?.notifyListeners("appStateChange", data: ["isActive": false])
        self?.notifyListeners("pause", data: [:])
      })
  }

  /// Stores `launchURL` (so cold-start `App.getLaunchUrl()` sees it) and notifies active
  /// `appUrlOpen` listeners (`kesoku://mode/translator`, `kesoku://pair?code=483920`, etc.).
  public func handleOpenURL(_ url: URL) {
    launchURL = url
    notifyListeners("appUrlOpen", data: ["url": url.absoluteString])
  }

  public override func handle(_ call: CapacitorPluginCall) {
    switch call.methodName {
    case "getInfo":
      call.resolve(AppPlugin.info())
    case "getState":
      call.resolve(["isActive": UIApplication.shared.applicationState == .active])
    case "getLaunchUrl":
      call.resolve(launchURL.map { ["url": $0.absoluteString] } ?? [:])
    case "getAppLanguage":
      let code =
        Locale.preferredLanguages.first?.split(separator: "-").first.map(String.init) ?? "en"
      call.resolve(["value": code])
    case "minimizeApp", "exitApp", "toggleBackButtonHandler":
      call.resolve()
    default:
      call.unimplemented()
    }
  }
}

/// `@capacitor/haptics`: tactile feedback (`impact`, `notification`, `vibrate`, `selection*`).
@MainActor
public final class HapticsPlugin: CapacitorPlugin {
  public private(set) var recordedEvents: [String] = []
  private let triggersSystemFeedback: Bool
  private var selectionGenerator: UISelectionFeedbackGenerator?

  public init(triggersSystemFeedback: Bool = true) {
    self.triggersSystemFeedback = triggersSystemFeedback
    super.init(pluginId: "Haptics")
  }

  public override var promiseMethods: [String] {
    ["impact", "notification", "vibrate", "selectionStart", "selectionChanged", "selectionEnd"]
  }

  public override func handle(_ call: CapacitorPluginCall) {
    switch call.methodName {
    case "impact":
      let rawStyle = (call.string("style") ?? "HEAVY").uppercased()
      let style: UIImpactFeedbackGenerator.FeedbackStyle
      switch rawStyle {
      case "LIGHT": style = .light
      case "MEDIUM": style = .medium
      default: style = .heavy
      }
      recordedEvents.append("impact:\(rawStyle)")
      if triggersSystemFeedback {
        let gen = UIImpactFeedbackGenerator(style: style)
        gen.prepare()
        gen.impactOccurred()
      }
      call.resolve()

    case "notification":
      let rawType = (call.string("type") ?? "SUCCESS").uppercased()
      let feedbackType: UINotificationFeedbackGenerator.FeedbackType
      switch rawType {
      case "WARNING": feedbackType = .warning
      case "ERROR": feedbackType = .error
      default: feedbackType = .success
      }
      recordedEvents.append("notification:\(rawType)")
      if triggersSystemFeedback {
        let gen = UINotificationFeedbackGenerator()
        gen.prepare()
        gen.notificationOccurred(feedbackType)
      }
      call.resolve()

    case "vibrate":
      let duration = call.int("duration") ?? 300
      recordedEvents.append("vibrate:\(duration)")
      if triggersSystemFeedback {
        let gen = UIImpactFeedbackGenerator(style: .medium)
        gen.prepare()
        gen.impactOccurred()
      }
      call.resolve()

    case "selectionStart":
      recordedEvents.append("selectionStart")
      if triggersSystemFeedback {
        let gen = UISelectionFeedbackGenerator()
        gen.prepare()
        selectionGenerator = gen
      }
      call.resolve()

    case "selectionChanged":
      recordedEvents.append("selectionChanged")
      if triggersSystemFeedback {
        let gen = selectionGenerator ?? UISelectionFeedbackGenerator()
        gen.selectionChanged()
        gen.prepare()
        selectionGenerator = gen
      }
      call.resolve()

    case "selectionEnd":
      recordedEvents.append("selectionEnd")
      selectionGenerator = nil
      call.resolve()

    default:
      call.unimplemented()
    }
  }
}

/// `@capacitor/preferences` compatibility plugin over `UserDefaults`.
@MainActor
public final class PreferencesPlugin: CapacitorPlugin {
  private var group = "CapacitorStorage"
  private let defaults: UserDefaults

  public init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
    super.init(pluginId: "Preferences")
  }

  public override var promiseMethods: [String] {
    ["configure", "get", "set", "remove", "keys", "clear", "migrate", "removeOld"]
  }

  private var prefix: String { group == "NativeStorage" ? "" : group + "." }

  /// Restores the last in-app UI language so native dialogs match before the Web layer boots.
  public override func load() {
    syncUiLanguage(defaults.string(forKey: prefix + KesokuLocalizer.uiLanguagePreferenceKey))
  }

  private func syncUiLanguage(_ value: String?) {
    let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    bridge?.uiLanguage = trimmed.isEmpty ? nil : trimmed
  }

  public override func handle(_ call: CapacitorPluginCall) {
    switch call.methodName {
    case "configure":
      if let g = call.string("group") { group = g }
      call.resolve()
    case "get":
      guard let key = call.string("key") else { return call.reject("Must provide a key") }
      call.resolve(["value": defaults.string(forKey: prefix + key) ?? NSNull()])
    case "set":
      guard let key = call.string("key") else { return call.reject("Must provide a key") }
      defaults.set(call.string("value") ?? "", forKey: prefix + key)
      if key == KesokuLocalizer.uiLanguagePreferenceKey { syncUiLanguage(call.string("value")) }
      call.resolve()
    case "remove":
      guard let key = call.string("key") else { return call.reject("Must provide a key") }
      defaults.removeObject(forKey: prefix + key)
      if key == KesokuLocalizer.uiLanguagePreferenceKey { syncUiLanguage(nil) }
      call.resolve()
    case "keys":
      call.resolve(["keys": ownKeys().map { String($0.dropFirst(prefix.count)) }])
    case "clear":
      ownKeys().forEach { defaults.removeObject(forKey: $0) }
      syncUiLanguage(nil)
      call.resolve()
    case "migrate":
      call.resolve(["migrated": [String](), "existing": [String]()])
    case "removeOld":
      call.resolve()
    default:
      call.unimplemented()
    }
  }

  private func ownKeys() -> [String] {
    defaults.dictionaryRepresentation().keys.filter { prefix.isEmpty || $0.hasPrefix(prefix) }
      .sorted()
  }
}

/// `@capacitor/keyboard` compatibility plugin emitting `keyboardWillShow` / `keyboardDidShow` /
/// `keyboardWillHide` / `keyboardDidHide` events and supporting `hide` / `getResizeMode`.
@MainActor
public final class KeyboardPlugin: CapacitorPlugin {
  private var resizeMode = "none"
  private var observers: [NSObjectProtocol] = []

  public init() {
    super.init(pluginId: "Keyboard")
  }

  public func invalidate() {
    observers.forEach { NotificationCenter.default.removeObserver($0) }
    observers.removeAll()
  }

  public override var promiseMethods: [String] {
    [
      "show", "hide", "setAccessoryBarVisible", "setScroll", "setStyle", "setResizeMode",
      "getResizeMode",
    ]
  }

  public override func load() {
    let center = NotificationCenter.default
    observers.append(
      center.addObserver(
        forName: UIResponder.keyboardWillShowNotification, object: nil, queue: .main
      ) { [weak self] note in
        let height = Self.keyboardHeight(from: note)
        self?.notifyListeners("keyboardWillShow", data: ["keyboardHeight": height])
      })
    observers.append(
      center.addObserver(
        forName: UIResponder.keyboardDidShowNotification, object: nil, queue: .main
      ) { [weak self] note in
        let height = Self.keyboardHeight(from: note)
        self?.notifyListeners("keyboardDidShow", data: ["keyboardHeight": height])
      })
    observers.append(
      center.addObserver(
        forName: UIResponder.keyboardWillHideNotification, object: nil, queue: .main
      ) { [weak self] _ in
        self?.notifyListeners("keyboardWillHide", data: [:])
      })
    observers.append(
      center.addObserver(
        forName: UIResponder.keyboardDidHideNotification, object: nil, queue: .main
      ) { [weak self] _ in
        self?.notifyListeners("keyboardDidHide", data: [:])
      })
  }

  private nonisolated static func keyboardHeight(from note: Notification) -> Double {
    guard let rect = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else {
      return 0
    }
    return Double(max(0, rect.height))
  }

  public override func handle(_ call: CapacitorPluginCall) {
    switch call.methodName {
    case "hide":
      bridge?.webView?.endEditing(true)
      call.resolve()
    case "show", "setAccessoryBarVisible", "setStyle":
      call.resolve()
    case "setScroll":
      if let disabled = call.bool("isDisabled") {
        bridge?.webView?.scrollView.isScrollEnabled = !disabled
      }
      call.resolve()
    case "setResizeMode":
      if let mode = call.string("mode"), !mode.isEmpty {
        resizeMode = mode
      }
      call.resolve()
    case "getResizeMode":
      call.resolve(["mode": resizeMode])
    default:
      call.unimplemented()
    }
  }
}
