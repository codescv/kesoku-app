import Foundation
import UIKit
import WebKit

/// Wraps a non-`Sendable` reference for hopping between queues (main-thread use only).
final class UncheckedBox<T>: @unchecked Sendable {
  let value: T
  init(_ value: T) { self.value = value }
}

/// Runs `body` on the main actor (synchronously when already on the main thread).
func onMain(_ body: @escaping @MainActor () -> Void) {
  if Thread.isMainThread {
    MainActor.assumeIsolated(body)
  } else {
    DispatchQueue.main.async { body() }
  }
}

/// One JS -> native plugin invocation. `resolve` / `reject` may be called from any thread.
public final class CapacitorPluginCall: @unchecked Sendable {
  public let callbackId: String
  public let pluginId: String
  public let methodName: String
  public let options: [String: Any]
  weak var bridge: CapacitorBridge?
  private let lock = NSLock()
  private var completed = false

  init(message: CapacitorCallMessage, bridge: CapacitorBridge?) {
    self.callbackId = message.callbackId
    self.pluginId = message.pluginId
    self.methodName = message.methodName
    self.options = message.options
    self.bridge = bridge
  }

  public func string(_ key: String) -> String? { KesokuJSON.string(options[key]) }
  public func bool(_ key: String) -> Bool? { KesokuJSON.bool(options[key]) }
  public func double(_ key: String) -> Double? { KesokuJSON.double(options[key]) }
  public func int(_ key: String) -> Int? { KesokuJSON.int(options[key]) }
  public func int64(_ key: String) -> Int64? { KesokuJSON.int64(options[key]) }
  public func object(_ key: String) -> [String: Any]? { KesokuJSON.object(options[key]) }
  public func array(_ key: String) -> [Any]? { KesokuJSON.array(options[key]) }

  private func markCompleted() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    if completed { return false }
    completed = true
    return true
  }

  public func resolve(_ data: [String: Any] = [:]) {
    guard markCompleted() else { return }
    let box = UncheckedBox(data)
    onMain { [self] in
      bridge?.sendResult(
        callbackId: callbackId, pluginId: pluginId, methodName: methodName, success: true,
        payload: box.value, save: false)
    }
  }

  public func reject(_ message: String, code: String? = nil, data: [String: Any]? = nil) {
    guard markCompleted() else { return }
    var error: [String: Any] = ["message": message]
    if let code { error["code"] = code }
    if let data { error["data"] = data }
    let box = UncheckedBox(error)
    onMain { [self] in
      bridge?.sendResult(
        callbackId: callbackId, pluginId: pluginId, methodName: methodName, success: false,
        payload: box.value, save: false)
    }
  }

  public func reject(_ error: Error) {
    if let pluginError = error as? CapacitorPluginError {
      reject(pluginError.message, code: pluginError.code)
    } else if let secretError = error as? SecretStoreError {
      reject(
        secretError.message,
        code: "UNAVAILABLE",
        data: ["status": Int(secretError.status)])
    } else {
      reject(error.localizedDescription)
    }
  }

  public func unimplemented() {
    reject("\"\(pluginId).\(methodName)()\" is not implemented on ios", code: "UNIMPLEMENTED")
  }

  /// Runs `work` on a background queue and resolves/rejects with its result.
  public func runAsync(
    on queue: DispatchQueue = .global(qos: .userInitiated),
    _ work: @escaping @Sendable () throws -> [String: Any]
  ) {
    queue.async { [self] in
      do { resolve(try work()) } catch { reject(error) }
    }
  }
}

/// Base class for native plugins: listener bookkeeping + method dispatch.
@MainActor
open class CapacitorPlugin: NSObject {
  public let pluginId: String
  public weak var bridge: CapacitorBridge?
  public private(set) var listeners: [String: [String]] = [:]

  public init(pluginId: String) {
    self.pluginId = pluginId
    super.init()
  }

  open var promiseMethods: [String] { [] }

  public var header: CapacitorPluginHeader {
    CapacitorPluginHeader(name: pluginId, promiseMethods: promiseMethods)
  }

  open func load() {}

  final func dispatch(_ call: CapacitorPluginCall) {
    switch call.methodName {
    case "addListener":
      guard let event = call.string("eventName"), call.callbackId != "-1" else { return }
      listeners[event, default: []].append(call.callbackId)
      listenerAdded(event)
    case "removeListener":
      let target = call.string("callbackId")
      if let event = call.string("eventName") {
        listeners[event]?.removeAll { $0 == target }
      } else {
        for key in listeners.keys { listeners[key]?.removeAll { $0 == target } }
      }
    case "removeAllListeners":
      listeners.removeAll()
      call.resolve()
    case "checkPermissions":
      call.resolve(permissions())
    case "requestPermissions":
      requestPermissions(call)
    default:
      handle(call)
    }
  }

  open func listenerAdded(_ eventName: String) {}

  /// Drops every registered `addListener` callback id (e.g. before reloading a terminated
  /// WebContent process or rolling back an OTA bundle so stale callback ids are never reused).
  public func clearListeners() {
    listeners.removeAll()
  }

  open func permissions() -> [String: Any] { [:] }

  open func requestPermissions(_ call: CapacitorPluginCall) {
    call.resolve(permissions())
  }

  open func handle(_ call: CapacitorPluginCall) {
    call.unimplemented()
  }

  public func hasListeners(_ eventName: String) -> Bool {
    !(listeners[eventName] ?? []).isEmpty
  }

  /// Emits `data` to every JS listener of `eventName` (callable from any thread).
  nonisolated public func notifyListeners(_ eventName: String, data: [String: Any]) {
    let box = UncheckedBox(data)
    onMain { [weak self] in
      guard let self, let bridge = self.bridge else { return }
      for callbackId in self.listeners[eventName] ?? [] {
        bridge.sendResult(
          callbackId: callbackId, pluginId: self.pluginId, methodName: "addListener", success: true,
          payload: box.value, save: true)
      }
    }
  }
}

/// Swallows `console.*` mirroring from `native-bridge.js` (prints in DEBUG builds).
@MainActor
final class ConsolePlugin: CapacitorPlugin {
  init() { super.init(pluginId: "Console") }
  override var promiseMethods: [String] { ["log"] }
  override func handle(_ call: CapacitorPluginCall) {
    #if DEBUG
      if call.methodName == "log" {
        print("[kesoku:web:\(call.string("level") ?? "log")] \(call.string("message") ?? "")")
      }
    #endif
    if call.callbackId != "-1" { call.resolve() }
  }
}

/// Capacitor 8 iOS bridge: hosts plugins, answers `native-bridge.js` messages and prompts, grants
/// origin-scoped microphone/camera capture for `HoldRecorder`, and configures the `WKWebView`.
@MainActor
public final class CapacitorBridge: NSObject {
  public private(set) var plugins: [String: CapacitorPlugin] = [:]
  private var order: [String] = []
  public weak var webView: WKWebView?
  public weak var viewController: UIViewController?
  public let assets: CapacitorWebAssetResolver
  /// Evaluates JS in the page; tests replace it to capture `fromNative` traffic.
  public var evaluateJavaScript: ((String) -> Void)?
  /// Opens a URL externally in Safari / system handler (tests override).
  public var openExternalURL: (URL) -> Void = { url in UIApplication.shared.open(url) }
  /// Most recent uncaught JS error reported by `native-bridge.js` (`js.error`).
  public fileprivate(set) var lastJSError: String?
  /// In-app UI language synced from the Web settings (`Preferences` key `kesoku_ui_lang`); `nil`
  /// follows the system language. Drives native dialogs and the QR scanner.
  public var uiLanguage: String?

  /// Localized button titles for `WKUIDelegate` JS `alert` / `confirm` / `prompt` panels.
  public var dialogCancelTitle: String { KesokuLocalizer.string("dialog.cancel", lang: uiLanguage) }
  public var dialogOKTitle: String { KesokuLocalizer.string("dialog.ok", lang: uiLanguage) }

  public init(assets: CapacitorWebAssetResolver) {
    self.assets = assets
    super.init()
    register(ConsolePlugin())
  }

  public func register(_ plugin: CapacitorPlugin) {
    if plugins[plugin.pluginId] == nil { order.append(plugin.pluginId) }
    plugins[plugin.pluginId] = plugin
    plugin.bridge = self
    plugin.load()
  }

  public func plugin<T: CapacitorPlugin>(_ type: T.Type) -> T? {
    plugins.values.first { $0 is T } as? T
  }

  public var pluginHeaders: [CapacitorPluginHeader] {
    order.filter { $0 != "Console" }.compactMap { plugins[$0]?.header }
  }

  public func nativeBridgeSource() -> String {
    guard let url = assets.nativeBridgeURL(), let js = try? String(contentsOf: url, encoding: .utf8)
    else {
      return "console.error('[kesoku] native-bridge.js missing from the app bundle');"
    }
    return js
  }

  public func userScriptSource() -> String {
    CapacitorBridgeScript.userScript(nativeBridgeJS: nativeBridgeSource(), headers: pluginHeaders)
  }

  public func makeConfiguration(schemeHandler: CapacitorSchemeHandler) -> WKWebViewConfiguration {
    let config = WKWebViewConfiguration()
    config.allowsInlineMediaPlayback = true
    // Critical so user tap on `<VoiceChip>` `▶` can asynchronously resolve a signed GCS audio URL
    // over WSS and call `audio.play()` without WebKit user-gesture expiration (`<VoiceChip>` itself
    // strictly enforces tap-to-play).
    config.mediaTypesRequiringUserActionForPlayback = []
    config.allowsAirPlayForMediaPlayback = true
    config.allowsPictureInPictureMediaPlayback = false
    config.suppressesIncrementalRendering = false
    config.websiteDataStore = .default()
    config.preferences.javaScriptCanOpenWindowsAutomatically = false
    config.defaultWebpagePreferences.allowsContentJavaScript = true
    if #available(iOS 18.0, *) {
      config.writingToolsBehavior = .none
    }
    config.setURLSchemeHandler(schemeHandler, forURLScheme: CapacitorServer.scheme)
    let controller = WKUserContentController()
    controller.add(WeakScriptMessageHandler(self), name: "bridge")
    controller.addUserScript(
      WKUserScript(
        source: userScriptSource(), injectionTime: .atDocumentStart, forMainFrameOnly: true))
    config.userContentController = controller
    return config
  }

  public func dispatch(_ message: CapacitorCallMessage) {
    let call = CapacitorPluginCall(message: message, bridge: self)
    guard let plugin = plugins[message.pluginId] else {
      if message.callbackId != "-1" {
        call.reject(
          "\"\(message.pluginId)\" plugin is not implemented on ios", code: "UNIMPLEMENTED")
      }
      return
    }
    plugin.dispatch(call)
  }

  /// Drops registered listener callback ids on every plugin before reloading a terminated
  /// WebContent process or rolling back an OTA bundle.
  public func clearAllPluginListeners() {
    for plugin in plugins.values { plugin.clearListeners() }
  }

  func sendResult(
    callbackId: String, pluginId: String, methodName: String, success: Bool, payload: [String: Any],
    save: Bool
  ) {
    guard callbackId != "-1" else { return }
    var result: [String: Any] = [
      "callbackId": callbackId,
      "pluginId": pluginId,
      "methodName": methodName,
      "success": success,
      "save": save,
    ]
    result[success ? "data" : "error"] = payload
    evaluate(CapacitorBridgeScript.fromNativeJS(result))
  }

  public func evaluate(_ js: String) {
    if let evaluateJavaScript {
      evaluateJavaScript(js)
    } else {
      webView?.evaluateJavaScript(js, completionHandler: nil)
    }
  }

  public func presentingViewController() -> UIViewController? {
    var top = viewController ?? webView?.window?.rootViewController
    while let presented = top?.presentedViewController, !presented.isBeingDismissed {
      top = presented
    }
    return top
  }

  /// Pure policy check for `WKUIDelegate` media capture (`getUserMedia`): grants microphone/camera
  /// strictly to the trusted local `capacitor://localhost` app origin.
  public nonisolated static func shouldGrantMediaCapture(
    scheme: String, host: String, type: WKMediaCaptureType
  ) -> Bool {
    guard scheme.lowercased() == CapacitorServer.scheme,
      host.lowercased() == CapacitorServer.host
    else {
      return false
    }
    switch type {
    case .microphone, .camera, .cameraAndMicrophone:
      return true
    @unknown default:
      return false
    }
  }
}

final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
  weak var bridge: CapacitorBridge?
  init(_ bridge: CapacitorBridge) { self.bridge = bridge }

  func userContentController(
    _ userContentController: WKUserContentController, didReceive message: WKScriptMessage
  ) {
    let body = UncheckedBox(message.body)
    MainActor.assumeIsolated {
      guard let bridge else { return }
      if let call = CapacitorCallMessage(body: body.value) {
        bridge.dispatch(call)
      } else if let dict = body.value as? [String: Any], (dict["type"] as? String) == "js.error" {
        let errText = String(describing: dict["error"] ?? "")
        bridge.lastJSError = errText
        #if DEBUG
          print("[kesoku:web:error] \(errText)")
        #endif
      }
    }
  }
}

extension CapacitorBridge: WKUIDelegate {
  public func webView(
    _ webView: WKWebView,
    decideMediaCapturePermissionFor origin: WKSecurityOrigin,
    initiatedByFrame frame: WKFrameInfo,
    type: WKMediaCaptureType,
    decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void
  ) {
    if Self.shouldGrantMediaCapture(scheme: origin.protocol, host: origin.host, type: type) {
      decisionHandler(.grant)
    } else {
      decisionHandler(.prompt)
    }
  }

  public func webView(
    _ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
    defaultText: String?,
    initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (String?) -> Void
  ) {
    if let answer = CapacitorBridgeScript.promptResponse(for: prompt) {
      completionHandler(answer)
      return
    }
    guard let presenter = presentingViewController() else {
      completionHandler(defaultText)
      return
    }
    let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
    alert.addTextField { $0.text = defaultText }
    alert.addAction(
      UIAlertAction(title: dialogCancelTitle, style: .cancel) { _ in completionHandler(nil) })
    alert.addAction(
      UIAlertAction(title: dialogOKTitle, style: .default) { [weak alert] _ in
        completionHandler(alert?.textFields?.first?.text ?? "")
      })
    presenter.present(alert, animated: true)
  }

  public func webView(
    _ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping @MainActor () -> Void
  ) {
    guard let presenter = presentingViewController() else {
      completionHandler()
      return
    }
    let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
    alert.addAction(
      UIAlertAction(title: dialogOKTitle, style: .default) { _ in completionHandler() })
    presenter.present(alert, animated: true)
  }

  public func webView(
    _ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping @MainActor (Bool) -> Void
  ) {
    guard let presenter = presentingViewController() else {
      completionHandler(false)
      return
    }
    let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
    alert.addAction(
      UIAlertAction(title: dialogCancelTitle, style: .cancel) { _ in completionHandler(false) })
    alert.addAction(
      UIAlertAction(title: dialogOKTitle, style: .default) { _ in completionHandler(true) })
    presenter.present(alert, animated: true)
  }

  public func webView(
    _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    if let url = navigationAction.request.url, url.scheme?.lowercased() != CapacitorServer.scheme {
      openExternalURL(url)
    }
    return nil
  }
}

extension CapacitorBridge: WKNavigationDelegate {
  public func webView(
    _ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
  ) {
    guard let url = navigationAction.request.url else {
      decisionHandler(.allow)
      return
    }
    let scheme = url.scheme?.lowercased() ?? ""
    if scheme == CapacitorServer.scheme || scheme == "about" || scheme == "blob" || scheme == "data"
    {
      decisionHandler(.allow)
      return
    }
    let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true
    if isMainFrame || !(scheme == "http" || scheme == "https") {
      openExternalURL(url)
      decisionHandler(.cancel)
      return
    }
    decisionHandler(.cancel)
  }

  public func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    clearAllPluginListeners()
    webView.reload()
  }

  public func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    (viewController as? KesokuWebViewController)?.syncSafeArea(force: true)
  }
}
