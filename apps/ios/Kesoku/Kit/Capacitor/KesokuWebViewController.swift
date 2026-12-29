import Foundation
import UIKit
import WebKit

/// Full-screen, edge-to-edge `WKWebView` controller running `@kesoku/client` (`Resources/www`)
/// over `capacitor://localhost`.
///
/// Enforces:
/// - Dynamic Warm Washi (`#FAF8F5` light) / Frosted Night (`#15171C` dark) background before CSS paint
/// - `allowsInlineMediaPlayback = true`, `mediaTypesRequiringUserActionForPlayback = []` so `<VoiceChip>`
///   can resolve signed GCS audio URLs over WSS and play without WebKit user-gesture expiration
/// - `WKUIDelegate` granting `.microphone` / `.camera` for `capacitor://localhost` (`HoldRecorder`)
/// - Clamped hardware safe-area insets (`--safe-top`, `--safe-t`, `--safe-area-inset-top`, `top <= 68pt`, `bottom <= 44pt`)
/// - `keyboardDidHide` outer `webView.scrollView.contentOffset` reset to `.zero`
@MainActor
public final class KesokuWebViewController: UIViewController, UIScrollViewDelegate {
  /// Warm Washi `#FAF8F5` in light mode, Frosted Night `#15171C` in dark mode (`tokens.css` §2).
  public static let dynamicBackgroundColor = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(red: 0x15 / 255.0, green: 0x17 / 255.0, blue: 0x1C / 255.0, alpha: 1.0)
      : UIColor(red: 0xFA / 255.0, green: 0xF8 / 255.0, blue: 0xF5 / 255.0, alpha: 1.0)
  }

  public let bridge: CapacitorBridge
  public let schemeHandler: CapacitorSchemeHandler
  public let sandbox: KesokuSandboxPaths
  public let bundledAssets: CapacitorWebAssetResolver
  public let otaManager: VibeOtaManager
  public let otaLaunch: VibeOtaLaunchDecision
  public let otaWatchdog: VibeOtaWatchdog
  public let secureStore: KesokuSecureStorePlugin
  public let tts: KesokuTtsPlugin
  public let selection: KesokuSelectionPlugin
  public let feedback: KesokuFeedbackPlugin
  public let ota: KesokuOtaPlugin
  public let camera: CameraPlugin
  public let haptics: HapticsPlugin
  public let app: AppPlugin
  public let preferences: PreferencesPlugin
  public let keyboard: KeyboardPlugin
  public private(set) var webView: WKWebView!
  public var kesokuWebView: KesokuWebView? { webView as? KesokuWebView }

  private var observers: [NSObjectProtocol] = []
  private var lastInsets: UIEdgeInsets?

  public init(
    bundles: [Bundle]? = nil,
    pickedMediaRoot: URL? = nil,
    dataRoot: URL? = nil,
    secrets: SecretStore? = nil,
    speechBackend: KesokuSpeechSynthesizing? = nil,
    defaults: UserDefaults = .standard,
    triggersHaptics: Bool = true,
    otaManager: VibeOtaManager? = nil
  ) {
    var searchBundles = bundles ?? [Bundle.main, Bundle(for: CapacitorBridge.self)]
    if searchBundles.isEmpty { searchBundles = [Bundle.main] }
    let bundled = CapacitorWebAssetResolver(bundles: searchBundles)

    let sb: KesokuSandboxPaths
    if let created = try? KesokuSandboxPaths(pickedMediaRoot: pickedMediaRoot, dataRoot: dataRoot) {
      sb = created
    } else {
      let fallbackPicked = FileManager.default.temporaryDirectory.appendingPathComponent(
        "KesokuPickedMedia", isDirectory: true)
      let fallbackData = FileManager.default.temporaryDirectory.appendingPathComponent(
        "KesokuData", isDirectory: true)
      sb = try! KesokuSandboxPaths(pickedMediaRoot: fallbackPicked, dataRoot: fallbackData)
    }

    let resolvedOtaManager =
      otaManager
      ?? KesokuOtaConfig.makeManager(otaRoot: KesokuOtaConfig.defaultOtaRoot(dataRoot: dataRoot))
    let launchDecision = resolvedOtaManager.prepareLaunch()
    // Keep `native-bridge.js` on the signed App Bundle (`bundled`), while isolating OTA web assets
    // strictly to the verified OTA directory (never mixing new/old Vite chunks).
    let schemeAssets: CapacitorWebAssetResolver =
      launchDecision.otaDirectory.map {
        CapacitorWebAssetResolver(roots: [$0], flatFallbackBundles: [])
      } ?? bundled

    let resolvedStore: SecretStore
    if let secrets {
      resolvedStore = secrets
    } else {
      let keychain = KeychainSecretStore()
      if keychain.probeEntitlement() == errSecMissingEntitlement {
        resolvedStore = InMemorySecretStore()
      } else {
        resolvedStore = keychain
      }
    }

    self.sandbox = sb
    self.bundledAssets = bundled
    self.otaManager = resolvedOtaManager
    self.otaLaunch = launchDecision
    self.otaWatchdog = VibeOtaWatchdog(
      needsConfirmation: launchDecision.needsConfirmation,
      timeoutSeconds: resolvedOtaManager.config.watchdogTimeoutSeconds)
    self.bridge = CapacitorBridge(assets: bundled)
    self.schemeHandler = CapacitorSchemeHandler(assets: schemeAssets, sandbox: sb)
    self.secureStore = KesokuSecureStorePlugin(store: resolvedStore)
    self.tts = KesokuTtsPlugin(backend: speechBackend)
    self.selection = KesokuSelectionPlugin()
    self.feedback = KesokuFeedbackPlugin()
    self.ota = KesokuOtaPlugin(manager: resolvedOtaManager)
    self.camera = CameraPlugin(sandbox: sb)
    self.haptics = HapticsPlugin(triggersSystemFeedback: triggersHaptics)
    self.app = AppPlugin()
    self.preferences = PreferencesPlugin(defaults: defaults)
    self.keyboard = KeyboardPlugin()

    super.init(nibName: nil, bundle: nil)

    self.ota.onDisarmWatchdog = { [weak self] in
      self?.otaWatchdog.disarm()
    }
    self.otaWatchdog.bindRollback(manager: resolvedOtaManager) { [weak self] rb in
      self?.applyOtaRollback(rb)
    }

    Self.registerPlugins(
      on: bridge,
      secureStore: secureStore,
      tts: tts,
      selection: selection,
      feedback: feedback,
      ota: ota,
      camera: camera,
      haptics: haptics,
      app: app,
      preferences: preferences,
      keyboard: keyboard)
    KesokuDeepLinkRouter.bind(appPlugin: app)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) is not supported")
  }

  isolated deinit {
    otaWatchdog.disarm()
    observers.forEach { NotificationCenter.default.removeObserver($0) }
  }

  public func invalidate() {
    otaWatchdog.disarm()
    observers.forEach { NotificationCenter.default.removeObserver($0) }
    observers.removeAll()
    app.invalidate()
    tts.invalidate()
    keyboard.invalidate()
  }

  private func applyOtaRollback(_ rb: VibeOtaRollbackResult) {
    bridge.clearAllPluginListeners()
    schemeHandler.assets =
      rb.targetDirectory.map {
        CapacitorWebAssetResolver(roots: [$0], flatFallbackBundles: [])
      } ?? bundledAssets
    if let url = URL(string: CapacitorServer.serverURL + "/") {
      webView?.load(VibeOtaHostHelpers.makeNoCacheReloadRequest(url: url))
    }
  }

  public static func registerPlugins(
    on bridge: CapacitorBridge,
    secureStore: KesokuSecureStorePlugin,
    tts: KesokuTtsPlugin,
    selection: KesokuSelectionPlugin,
    feedback: KesokuFeedbackPlugin = KesokuFeedbackPlugin(),
    ota: KesokuOtaPlugin? = nil,
    camera: CameraPlugin,
    haptics: HapticsPlugin,
    app: AppPlugin,
    preferences: PreferencesPlugin,
    keyboard: KeyboardPlugin
  ) {
    bridge.register(secureStore)
    bridge.register(tts)
    bridge.register(selection)
    bridge.register(feedback)
    if let ota { bridge.register(ota) }
    bridge.register(camera)
    bridge.register(haptics)
    bridge.register(app)
    bridge.register(preferences)
    bridge.register(keyboard)
  }

  public override func loadView() {
    let config = bridge.makeConfiguration(schemeHandler: schemeHandler)
    let initialBounds = CGRect(x: 0, y: 0, width: 390, height: 844)
    let webView = KesokuWebView(frame: initialBounds, configuration: config)
    webView.isOpaque = false
    webView.backgroundColor = Self.dynamicBackgroundColor
    webView.scrollView.backgroundColor = Self.dynamicBackgroundColor
    webView.scrollView.contentInsetAdjustmentBehavior = .never
    webView.scrollView.bounces = false
    webView.scrollView.alwaysBounceVertical = false
    webView.scrollView.alwaysBounceHorizontal = false
    webView.scrollView.bouncesZoom = false
    webView.scrollView.minimumZoomScale = 1.0
    webView.scrollView.maximumZoomScale = 1.0
    webView.scrollView.showsVerticalScrollIndicator = false
    webView.scrollView.showsHorizontalScrollIndicator = false
    webView.scrollView.pinchGestureRecognizer?.isEnabled = false
    webView.scrollView.delegate = self
    webView.allowsBackForwardNavigationGestures = false
    webView.allowsLinkPreview = false
    if #available(iOS 16.4, *) {
      webView.isInspectable = true
    }
    webView.uiDelegate = bridge
    webView.navigationDelegate = bridge
    bridge.webView = webView
    bridge.viewController = self
    self.webView = webView

    let container = UIView(frame: initialBounds)
    container.backgroundColor = Self.dynamicBackgroundColor
    webView.frame = container.bounds
    webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    container.addSubview(webView)
    view = container
  }

  public override func viewDidLoad() {
    super.viewDidLoad()
    let center = NotificationCenter.default
    for name in [
      UIResponder.keyboardDidShowNotification,
      UIResponder.keyboardDidChangeFrameNotification,
    ] {
      observers.append(
        center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
          MainActor.assumeIsolated { self?.syncSafeArea() }
        })
    }
    observers.append(
      center.addObserver(
        forName: UIResponder.keyboardDidHideNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.keyboardDidHide() }
      })
    observers.append(
      center.addObserver(
        forName: UIApplication.willResignActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.otaWatchdog.pause() }
      })
    observers.append(
      center.addObserver(
        forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.otaWatchdog.pause() }
      })
    observers.append(
      center.addObserver(
        forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated {
          self?.syncSafeArea(force: true)
          self?.otaWatchdog.armIfNeeded()
        }
      })

    otaWatchdog.armIfNeeded()
    webView.load(URLRequest(url: URL(string: CapacitorServer.serverURL + "/")!))
  }

  // MARK: - UIScrollViewDelegate (Pinch-Zoom Disable)

  public func viewForZooming(in scrollView: UIScrollView) -> UIView? {
    nil
  }

  public func scrollViewDidZoom(_ scrollView: UIScrollView) {
    if scrollView.zoomScale != 1.0 {
      scrollView.setZoomScale(1.0, animated: false)
    }
  }

  // MARK: - Clamped Safe Area & Keyboard Scroll Reset

  public override func viewSafeAreaInsetsDidChange() {
    super.viewSafeAreaInsetsDidChange()
    syncSafeArea()
  }

  public override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    syncSafeArea()
  }

  public override func viewWillTransition(
    to size: CGSize, with coordinator: any UIViewControllerTransitionCoordinator
  ) {
    super.viewWillTransition(to: size, with: coordinator)
    coordinator.animate(alongsideTransition: nil) { [weak self] _ in
      self?.syncSafeArea(force: true)
    }
  }

  /// Hardware-only safe-area insets read from the window and clamped (`top <= 68pt`, `bottom <= 44pt`).
  public var hardwareSafeAreaInsets: UIEdgeInsets {
    guard let webView else { return .zero }
    let raw = webView.window?.safeAreaInsets ?? view.safeAreaInsets
    let c = CapacitorBridgeScript.clampedSafeArea(
      top: Double(raw.top), right: Double(raw.right),
      bottom: Double(raw.bottom), left: Double(raw.left))
    return UIEdgeInsets(
      top: CGFloat(c.top), left: CGFloat(c.left),
      bottom: CGFloat(c.bottom), right: CGFloat(c.right))
  }

  public func syncSafeArea(force: Bool = false) {
    guard isViewLoaded, let webView else { return }
    let insets = hardwareSafeAreaInsets
    if !force, insets == lastInsets, !webView.isLoading { return }
    lastInsets = insets
    webView.evaluateJavaScript(
      CapacitorBridgeScript.safeAreaJS(
        top: Double(insets.top), right: Double(insets.right),
        bottom: Double(insets.bottom), left: Double(insets.left)),
      completionHandler: nil)
  }

  /// Resets outer `WKWebView.scrollView.contentOffset` after the software keyboard hides so the
  /// persistent bottom composer dock and sheets never remain vertically shifted.
  public func keyboardDidHide() {
    guard isViewLoaded, let webView else { return }
    if webView.scrollView.contentOffset != .zero {
      webView.scrollView.setContentOffset(.zero, animated: false)
    }
    syncSafeArea(force: true)
  }

  public override var preferredStatusBarStyle: UIStatusBarStyle { .default }

  // MARK: - Incoming Deep Links (`kesoku://mode/*`, `kesoku://pair?code=*`)

  public func open(url: URL) {
    app.handleOpenURL(url)
  }
}
