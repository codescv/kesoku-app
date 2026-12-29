import Foundation

/// Native UI string lookup that follows the in-app language chosen in the Web settings
/// (`Settings.language`, mirrored to `Preferences` key `kesoku_ui_lang`) and otherwise the system
/// language: `zh*` -> `zh-Hans`, `ja*` -> `ja`, everything else -> `en`.
///
/// Strings come from the bundled `{en,zh-Hans,ja}.lproj/Localizable.strings`; the built-in table
/// mirrors them so lookups also work in bundles without the `.lproj` resources.
public enum KesokuLocalizer {
  /// `Preferences` key the Web layer writes with the resolved UI locale (`zh-CN` / `en` / `ja`).
  public static let uiLanguagePreferenceKey = "kesoku_ui_lang"
  /// Localizations shipped in the app bundle (`apple.locales_to_include`).
  public static let supportedLocalizations = ["en", "zh-Hans", "ja"]

  /// Built-in copy of `Localizable.strings` (kept in parity by `KesokuPluginsTests`).
  public static let table: [String: [String: String]] = [
    "en": [
      "intent.open_translator.title": "Open Translator",
      "intent.open_translator.short_title": "Translator",
      "intent.open_travel.title": "Open Travel Assistant",
      "intent.open_travel.short_title": "Travel Assistant",
      "intent.open_pokemon.title": "Open Pokémon Assistant",
      "intent.open_pokemon.short_title": "Pokémon Assistant",
      "qr.hint": "Point at the kesoku app pair QR code in your terminal",
      "qr.cancel": "Cancel",
      "qr.pick_from_library": "Choose QR from Photos",
      "qr.not_found": "No QR code found in the selected photo",
      "dialog.cancel": "Cancel",
      "dialog.ok": "OK",
    ],
    "zh-Hans": [
      "intent.open_translator.title": "打开通用翻译",
      "intent.open_translator.short_title": "通用翻译",
      "intent.open_travel.title": "打开旅游助手",
      "intent.open_travel.short_title": "旅游助手",
      "intent.open_pokemon.title": "打开宝可梦助手",
      "intent.open_pokemon.short_title": "宝可梦助手",
      "qr.hint": "对准终端上的 kesoku app pair 二维码",
      "qr.cancel": "取消",
      "qr.pick_from_library": "从相册识别二维码",
      "qr.not_found": "未在所选图片中识别到二维码",
      "dialog.cancel": "取消",
      "dialog.ok": "确定",
    ],
    "ja": [
      "intent.open_translator.title": "翻訳を開く",
      "intent.open_translator.short_title": "翻訳",
      "intent.open_travel.title": "旅行アシスタントを開く",
      "intent.open_travel.short_title": "旅行アシスタント",
      "intent.open_pokemon.title": "ポケモンアシスタントを開く",
      "intent.open_pokemon.short_title": "ポケモンアシスタント",
      "qr.hint": "ターミナルの kesoku app pair QRコードに向けてください",
      "qr.cancel": "キャンセル",
      "qr.pick_from_library": "写真からQRコードを読み取る",
      "qr.not_found": "選択した画像からQRコードを検出できませんでした",
      "dialog.cancel": "キャンセル",
      "dialog.ok": "OK",
    ],
  ]

  private final class BundleToken {}

  /// Maps a language tag to a shipped localization; `nil` / empty / `system` means "no override".
  public static func normalize(_ raw: String?) -> String? {
    guard let s = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !s.isEmpty,
      s != "system"
    else { return nil }
    if s.hasPrefix("zh") { return "zh-Hans" }
    if s.hasPrefix("ja") { return "ja" }
    return "en"
  }

  /// Explicit `lang` wins; otherwise the first system language (`zh*` / `ja*` / else `en`).
  public static func resolve(
    _ lang: String?, preferred: [String] = Locale.preferredLanguages
  ) -> String {
    normalize(lang) ?? normalize(preferred.first) ?? "en"
  }

  /// Localized string for `key` in `lang` (or the system language), looked up in the bundled
  /// `<code>.lproj/Localizable.strings`, then the built-in table, then English.
  public static func string(
    _ key: String, lang: String?, preferred: [String] = Locale.preferredLanguages
  ) -> String {
    let code = resolve(lang, preferred: preferred)
    let missing = "\u{0}"
    var seen = Set<String>()
    for bundle in [Bundle.main, Bundle(for: BundleToken.self)]
    where seen.insert(bundle.bundlePath).inserted {
      if let path = bundle.path(forResource: code, ofType: "lproj"), let lproj = Bundle(path: path)
      {
        let value = lproj.localizedString(forKey: key, value: missing, table: "Localizable")
        if value != missing, value != key, !value.isEmpty { return value }
      }
    }
    return table[code]?[key] ?? table["en"]?[key] ?? key
  }
}
