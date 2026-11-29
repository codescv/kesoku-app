import Foundation
import UIKit
import Capacitor

/// Native bridge for chat text-selection actions and OS edit-menu suppression on iOS.
///
/// JS API:
/// - `setSystemMenuSuppressed({ suppressed: boolean })`
/// - `copyText({ text: string })`
/// - `shareText({ text: string, title?: string, rect?: { x, y, width, height } }) -> { shared: boolean }`
/// - `lookupTerm({ text: string }) -> { presented: boolean, hasDefinition?: boolean }`
@objc(KesokuSelectionPlugin)
public class KesokuSelectionPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "KesokuSelectionPlugin"
    public let jsName = "KesokuSelection"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setSystemMenuSuppressed", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "copyText", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareText", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "lookupTerm", returnType: CAPPluginReturnPromise)
    ]

    private static let maxLookupScalars = 200

    private static func topmostViewController(from root: UIViewController?) -> UIViewController? {
        var current = root
        while let next = current?.presentedViewController, !next.isBeingDismissed {
            current = next
        }
        return current
    }

    private static func clampedPopoverRect(_ rect: CGRect?, in bounds: CGRect) -> CGRect {
        guard bounds.width > 0, bounds.height > 0 else {
            return CGRect(x: bounds.midX, y: bounds.midY, width: 1, height: 1)
        }
        guard let rect,
              rect.origin.x.isFinite, rect.origin.y.isFinite,
              rect.size.width.isFinite, rect.size.height.isFinite else {
            return CGRect(x: bounds.midX, y: bounds.midY, width: 1, height: 1)
        }
        let maxX = max(bounds.minX, bounds.maxX - 1)
        let maxY = max(bounds.minY, bounds.maxY - 1)
        let x = min(max(rect.origin.x, bounds.minX), maxX)
        let y = min(max(rect.origin.y, bounds.minY), maxY)
        let width = min(max(rect.size.width, 1), max(1, bounds.maxX - x))
        let height = min(max(rect.size.height, 1), max(1, bounds.maxY - y))
        return CGRect(x: x, y: y, width: width, height: height)
    }

    private static func parseRect(_ dict: JSObject?) -> CGRect? {
        guard let dict,
              let x = (dict["x"] as? NSNumber)?.doubleValue,
              let y = (dict["y"] as? NSNumber)?.doubleValue,
              let width = (dict["width"] as? NSNumber)?.doubleValue,
              let height = (dict["height"] as? NSNumber)?.doubleValue else {
            return nil
        }
        return CGRect(x: x, y: y, width: max(0, width), height: max(0, height))
    }

    @objc func setSystemMenuSuppressed(_ call: CAPPluginCall) {
        let suppressed = call.getBool("suppressed") ?? false
        DispatchQueue.main.async {
            if let vc = self.bridge?.viewController as? MainViewController {
                vc.setSystemMenuSuppressed(suppressed)
            }
            call.resolve(["suppressed": suppressed])
        }
    }

    @objc func copyText(_ call: CAPPluginCall) {
        guard let text = call.getString("text"), !text.isEmpty else {
            call.reject("copyText requires non-empty text", "INVALID_TEXT")
            return
        }
        DispatchQueue.main.async {
            UIPasteboard.general.string = text
            call.resolve(["copied": true])
        }
    }

    @objc func shareText(_ call: CAPPluginCall) {
        guard let text = call.getString("text"),
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            call.reject("shareText requires non-empty text", "INVALID_TEXT")
            return
        }
        let rawTitle = call.getString("title")?.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = (rawTitle?.isEmpty == false) ? rawTitle : nil
        let rect = Self.parseRect(call.getObject("rect"))

        DispatchQueue.main.async {
            guard let presenter = Self.topmostViewController(from: self.bridge?.viewController) else {
                call.resolve(["shared": false])
                return
            }

            let itemSource = KesokuShareTextItemSource(text: text, subject: title)
            let activityVC = UIActivityViewController(activityItems: [itemSource], applicationActivities: nil)

            if let popover = activityVC.popoverPresentationController {
                let sourceView = presenter.view ?? self.bridge?.webView
                popover.sourceView = sourceView
                if let bounds = sourceView?.bounds {
                    popover.sourceRect = Self.clampedPopoverRect(rect, in: bounds)
                }
                if rect == nil {
                    popover.permittedArrowDirections = []
                }
            }

            presenter.present(activityVC, animated: true)
            call.resolve(["shared": true])
        }
    }

    @objc func lookupTerm(_ call: CAPPluginCall) {
        let raw = (call.getString("text") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let collapsed = raw.components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        let text = String(collapsed.unicodeScalars.prefix(Self.maxLookupScalars))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else {
            call.resolve(["presented": false])
            return
        }

        DispatchQueue.main.async {
            guard let presenter = Self.topmostViewController(from: self.bridge?.viewController) else {
                call.resolve(["presented": false])
                return
            }
            // Always present UIReferenceLibraryViewController so the user also gets iOS's
            // built-in "Search Web" fallback even when no local dictionary defines the term.
            let hasDef = UIReferenceLibraryViewController.dictionaryHasDefinition(forTerm: text)
            let referenceVC = UIReferenceLibraryViewController(term: text)
            referenceVC.modalPresentationStyle = .pageSheet
            presenter.present(referenceVC, animated: true)
            call.resolve(["presented": true, "hasDefinition": hasDef])
        }
    }
}

private final class KesokuShareTextItemSource: NSObject, UIActivityItemSource {
    private let text: String
    private let subject: String?

    init(text: String, subject: String?) {
        self.text = text
        self.subject = subject
        super.init()
    }

    func activityViewControllerPlaceholderItem(_ activityViewController: UIActivityViewController) -> Any {
        text
    }

    func activityViewController(
        _ activityViewController: UIActivityViewController,
        itemForActivityType activityType: UIActivity.ActivityType?
    ) -> Any? {
        text
    }

    func activityViewController(
        _ activityViewController: UIActivityViewController,
        subjectForActivityType activityType: UIActivity.ActivityType?
    ) -> String {
        subject ?? ""
    }
}
