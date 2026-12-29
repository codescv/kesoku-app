import Foundation
import UIKit
import WebKit

/// Custom `WKWebView` subclass that suppresses iOS's system text-selection edit callout
/// (`Copy / Look Up / Translate / Share / Writing Tools`) strictly while the web layer signals an
/// active chat-message touch or selection (`suppressSystemEditMenu == true`), while keeping normal
/// system edit menus intact inside editable fields (`<input>`, `<textarea>`, `[contenteditable]`).
///
/// Starting in iOS 18.2+, UIKit only walks `buildMenu(with:)` up to `WKWebView` (stopping before
/// the owning `UIViewController`), so menu suppression MUST live directly on this subclass.
@MainActor
public final class KesokuWebView: WKWebView {
  /// Context menu identifiers explicitly stripped while `suppressSystemEditMenu` is active.
  public static let suppressedContextMenuIdentifiers: [UIMenu.Identifier] = [
    .standardEdit,
    .lookup,
    .share,
    .replace,
    .speech,
    .textStyle,
    .writingDirection,
    .format,
    .spelling,
    .substitutions,
    .transformations,
    .find,
    .learn,
    .autoFill,
  ]

  /// When `true`, suppresses iOS's system context edit menu so Kesoku's floating selection toolbar
  /// never collides with UIKit's `UIEditMenuInteraction` callout.
  public var suppressSystemEditMenu: Bool = false {
    didSet {
      guard oldValue != suppressSystemEditMenu else { return }
      UIMenuSystem.context.setNeedsRebuild()
      if suppressSystemEditMenu {
        dismissActiveEditMenus()
      }
    }
  }

  public override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    if suppressSystemEditMenu {
      return false
    }
    return super.canPerformAction(action, withSender: sender)
  }

  public override func buildMenu(with builder: any UIMenuBuilder) {
    super.buildMenu(with: builder)
    guard suppressSystemEditMenu, builder.system == .context else { return }
    builder.replaceChildren(ofMenu: .root) { _ in [] }
    for identifier in Self.suppressedContextMenuIdentifiers {
      builder.remove(menu: identifier)
    }
  }

  /// Dismisses any in-flight `UIEditMenuInteraction` attached to the web view or any descendant
  /// subview (including `scrollView` and its subviews) using only public UIKit APIs.
  public func dismissActiveEditMenus() {
    var visited = Set<ObjectIdentifier>()
    func walk(_ view: UIView) {
      guard visited.insert(ObjectIdentifier(view)).inserted else { return }
      view.interactions
        .compactMap { $0 as? UIEditMenuInteraction }
        .forEach { $0.dismissMenu() }
      for subview in view.subviews {
        walk(subview)
      }
    }
    walk(self)
    walk(scrollView)
  }
}
