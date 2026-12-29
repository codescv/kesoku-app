import AppIntents
import Foundation

/// Siri, Shortcuts app, Spotlight, and Action Button shortcuts launching directly into
/// `kesoku://mode/{translator,travel,pokemon}` (zero extra entitlements required).
public struct OpenTranslatorIntent: AppIntent {
  public static let title = LocalizedStringResource(
    "intent.open_translator.title", defaultValue: "Open Translator")
  public static let openAppWhenRun: Bool = true

  public init() {}

  @MainActor
  public func perform() async throws -> some IntentResult {
    KesokuDeepLinkRouter.open(KesokuModeShortcutURL.translator)
    return .result()
  }
}

public struct OpenTravelIntent: AppIntent {
  public static let title = LocalizedStringResource(
    "intent.open_travel.title", defaultValue: "Open Travel Assistant")
  public static let openAppWhenRun: Bool = true

  public init() {}

  @MainActor
  public func perform() async throws -> some IntentResult {
    KesokuDeepLinkRouter.open(KesokuModeShortcutURL.travel)
    return .result()
  }
}

public struct OpenPokemonIntent: AppIntent {
  public static let title = LocalizedStringResource(
    "intent.open_pokemon.title", defaultValue: "Open Pokémon Assistant")
  public static let openAppWhenRun: Bool = true

  public init() {}

  @MainActor
  public func perform() async throws -> some IntentResult {
    KesokuDeepLinkRouter.open(KesokuModeShortcutURL.pokemon)
    return .result()
  }
}

public struct KesokuAppShortcuts: AppShortcutsProvider {
  public static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: OpenTranslatorIntent(),
      phrases: [
        "Open Translator in \(.applicationName)",
        "\(.applicationName) Translator",
      ],
      shortTitle: LocalizedStringResource(
        "intent.open_translator.short_title", defaultValue: "Translator"),
      systemImageName: "character.bubble"
    )
    AppShortcut(
      intent: OpenTravelIntent(),
      phrases: [
        "Open Travel Assistant in \(.applicationName)",
        "\(.applicationName) Travel Assistant",
      ],
      shortTitle: LocalizedStringResource(
        "intent.open_travel.short_title", defaultValue: "Travel Assistant"),
      systemImageName: "airplane.departure"
    )
    AppShortcut(
      intent: OpenPokemonIntent(),
      phrases: [
        "Open Pokémon Assistant in \(.applicationName)",
        "\(.applicationName) Pokémon Assistant",
      ],
      shortTitle: LocalizedStringResource(
        "intent.open_pokemon.short_title", defaultValue: "Pokémon Assistant"),
      systemImageName: "sparkles"
    )
  }
}

public enum KesokuModeShortcutURL {
  public static let translator = URL(string: "kesoku://mode/translator")!
  public static let travel = URL(string: "kesoku://mode/travel")!
  public static let pokemon = URL(string: "kesoku://mode/pokemon")!
}
