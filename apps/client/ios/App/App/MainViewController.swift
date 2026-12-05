import UIKit
import WebKit
import Capacitor

/// Custom WKWebView that can suppress the OS text-selection edit menu on chat messages
/// while preserving selection handles and standard editing menus inside form inputs.
final class KesokuWebView: WKWebView {
    var systemMenuSuppressed = false

    override func buildMenu(with builder: UIMenuBuilder) {
        if systemMenuSuppressed, builder.system == .context {
            Self.stripEditMenus(from: builder)
            return
        }
        super.buildMenu(with: builder)
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if systemMenuSuppressed {
            return false
        }
        return super.canPerformAction(action, withSender: sender)
    }

    static func stripEditMenus(from builder: UIMenuBuilder) {
        builder.replaceChildren(ofMenu: .root) { _ in [] }
        var menus: [UIMenu.Identifier] = [
            .standardEdit,
            .replace,
            .format,
            .textStyle,
            .writingDirection,
            .learn,
            .speech,
            .spelling,
            .substitutions,
            .transformations
        ]
        if #available(iOS 16.0, *) {
            menus.append(contentsOf: [.lookup, .share, .find])
        }
        if #available(iOS 17.0, *) {
            menus.append(.autoFill)
        }
        for id in menus {
            builder.remove(menu: id)
        }
    }
}

/// Root view controller: the standard Capacitor bridge plus Kesoku's local plugins.
///
/// The WKWebView is laid out edge-to-edge (`ios.contentInset = 'never'` in
/// capacitor.config.ts); the page handles notches and the home indicator itself with
/// `env(safe-area-inset-*)` (index.html uses `viewport-fit=cover`).
class MainViewController: CAPBridgeViewController {
    private var hasAppeared = false
    private var systemMenuSuppressed = false

    override func webView(with frame: CGRect, configuration: WKWebViewConfiguration) -> WKWebView {
        if #available(iOS 18.0, *) {
            configuration.writingToolsBehavior = .none
        }
        let view = KesokuWebView(frame: frame, configuration: configuration)
        view.systemMenuSuppressed = systemMenuSuppressed
        return view
    }

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        bridge?.registerPluginInstance(KesokuSecureStorePlugin())
        bridge?.registerPluginInstance(KesokuSelectionPlugin())
        bridge?.registerPluginInstance(KesokuTtsPlugin())
        bridge?.registerPluginInstance(KesokuFeedbackPlugin())
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        let background = UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(red: 0x15 / 255.0, green: 0x17 / 255.0, blue: 0x1C / 255.0, alpha: 1)
                : UIColor(red: 0xFA / 255.0, green: 0xF8 / 255.0, blue: 0xF5 / 255.0, alpha: 1)
        }
        view.backgroundColor = background
        webView?.isOpaque = false
        webView?.backgroundColor = background
        webView?.scrollView.backgroundColor = background
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if !hasAppeared {
            hasAppeared = true
            // Plugins are registered and listening now; release deep links queued by App
            // Intents that ran before the bridge finished loading.
            DispatchQueue.main.async {
                KesokuDeepLinkRouter.markReady()
            }
        }
    }

    override func buildMenu(with builder: UIMenuBuilder) {
        if systemMenuSuppressed, builder.system == .context {
            KesokuWebView.stripEditMenus(from: builder)
            return
        }
        super.buildMenu(with: builder)
    }

    /// Suppress or restore the OS text-selection edit menu on the embedded WKWebView.
    @MainActor func setSystemMenuSuppressed(_ suppressed: Bool) {
        systemMenuSuppressed = suppressed
        if let kesokuWebView = webView as? KesokuWebView {
            kesokuWebView.systemMenuSuppressed = suppressed
        }
        UIMenuSystem.context.setNeedsRebuild()
        if suppressed, let root = webView {
            dismissEditMenus(in: root)
        }
    }

    @MainActor private func dismissEditMenus(in root: UIView) {
        if #available(iOS 16.0, *) {
            for interaction in root.interactions {
                if let editMenu = interaction as? UIEditMenuInteraction {
                    editMenu.dismissMenu()
                }
            }
            for subview in root.subviews {
                dismissEditMenus(in: subview)
            }
        } else {
            UIMenuController.shared.hideMenu()
        }
    }
}

/// Delivers in-app `kesoku://` URLs (from App Intents) to the web layer through the same
/// path as URLs opened by the system, i.e. the App plugin's `appUrlOpen` event.
enum KesokuDeepLinkRouter {
    @MainActor private static var ready = false
    @MainActor private static var pending: [URL] = []

    @MainActor static func open(_ url: URL) {
        if ready {
            deliver(url)
        } else {
            pending.append(url)
        }
    }

    @MainActor static func markReady() {
        ready = true
        let queued = pending
        pending.removeAll()
        queued.forEach(deliver)
    }

    @MainActor private static func deliver(_ url: URL) {
        _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, open: url, options: [:])
    }
}
