import AVFoundation
import CoreGraphics
import CoreImage
import Foundation
import ImageIO
import PhotosUI
import UIKit
import UniformTypeIdentifiers

/// `@capacitor/camera` native implementation supporting `chooseFromGallery` (`PHPickerViewController`
/// multi-select with `limit`, `allowMultipleSelection`, `quality`), `getPhoto` / `takePhoto`
/// (`UIImagePickerController` `.camera` when available, else `PHPickerViewController`), and
/// `scanQRCode` (`AVCaptureSession` `.qr` live hardware scanner + `PHPickerViewController` ->
/// `CIDetectorTypeQRCode` photo QR decoding), writing orientation-normalized JPEGs into jailed
/// `<NSTemporaryDirectory()>/KesokuPickedMedia/<uuid>.jpg`.
@MainActor
public final class CameraPlugin: CapacitorPlugin {
  public static let cancelledMessage = "User cancelled photos app"
  /// "No QR code found" in the system language (see `localizedQRNotFoundMessage(lang:)`).
  public static var qrNotFoundMessage: String { localizedQRNotFoundMessage(lang: nil) }

  /// "No QR code found" in `lang` (`zh-CN` / `en` / `ja`, else the system language).
  public static func localizedQRNotFoundMessage(lang: String?) -> String {
    KesokuLocalizer.string("qr.not_found", lang: lang)
  }

  /// Live scanner chrome (hint, cancel, pick-from-Photos) in `lang` or the system language.
  public static func qrScannerStrings(lang: String?) -> (
    hint: String, cancel: String, library: String
  ) {
    (
      KesokuLocalizer.string("qr.hint", lang: lang),
      KesokuLocalizer.string("qr.cancel", lang: lang),
      KesokuLocalizer.string("qr.pick_from_library", lang: lang)
    )
  }

  public let sandbox: KesokuSandboxPaths
  /// Optional test hook overriding UI presentation (`nil` uses real `PHPickerViewController` / `UIImagePickerController`).
  public var testGalleryHandler: ((_ limit: Int, _ quality: Int) throws -> [UIImage]?)?
  public var testPhotoHandler: ((_ source: String, _ quality: Int) throws -> UIImage?)?
  public var testQrScanHandler: (() throws -> String?)?
  /// Optional test hooks for deterministic camera authorization testing without system TCC prompts.
  public var testCameraAuthorizationStatus: (() -> AVAuthorizationStatus)?
  public var testRequestCameraAccess: ((@escaping @Sendable (Bool) -> Void) -> Void)?
  /// Localization (`en` / `zh-Hans` / `ja`) used by the most recent `scanQRCode` call.
  public private(set) var lastQRScanLocalization: String?

  private var activeCoordinator: AnyObject?

  public init(sandbox: KesokuSandboxPaths) {
    self.sandbox = sandbox
    super.init(pluginId: "Camera")
  }

  public override var promiseMethods: [String] {
    [
      "chooseFromGallery", "getPhoto", "takePhoto", "pickImages",
      "getLimitedLibraryPhotos", "pickLimitedLibraryPhotos", "scanQRCode",
    ]
  }

  private func cameraAuthorizationStatus() -> AVAuthorizationStatus {
    testCameraAuthorizationStatus?() ?? AVCaptureDevice.authorizationStatus(for: .video)
  }

  private static func permissionState(for status: AVAuthorizationStatus) -> String {
    switch status {
    case .authorized: return "granted"
    case .notDetermined: return "prompt"
    case .denied, .restricted: return "denied"
    @unknown default: return "prompt"
    }
  }

  public override func permissions() -> [String: Any] {
    ["camera": Self.permissionState(for: cameraAuthorizationStatus()), "photos": "granted"]
  }

  public override func requestPermissions(_ call: CapacitorPluginCall) {
    let requested = (call.array("permissions") as? [String]) ?? ["camera", "photos"]
    guard requested.contains("camera") else {
      call.resolve(permissions())
      return
    }
    let status = cameraAuthorizationStatus()
    guard status == .notDetermined else {
      call.resolve(permissions())
      return
    }
    let finish: @Sendable (Bool) -> Void = { granted in
      call.resolve(["camera": granted ? "granted" : "denied", "photos": "granted"])
    }
    if let testRequestCameraAccess {
      testRequestCameraAccess(finish)
    } else {
      AVCaptureDevice.requestAccess(for: .video, completionHandler: finish)
    }
  }

  /// Decodes a QR code string from `image` using `CIDetectorTypeQRCode` (trying both normal and
  /// color-inverted `CIColorInvert` so white-on-black terminal ASCII QR screenshots also decode).
  public nonisolated static func decodeQRCode(from image: UIImage) -> String? {
    let baseCI: CIImage?
    if let ci = image.ciImage {
      baseCI = ci
    } else if let cg = image.cgImage {
      baseCI = CIImage(cgImage: cg)
    } else {
      baseCI = CIImage(image: image)
    }
    guard let ciImage = baseCI,
      let detector = CIDetector(
        ofType: CIDetectorTypeQRCode,
        context: nil,
        options: [CIDetectorAccuracy: CIDetectorAccuracyHigh])
    else { return nil }

    for candidate in [ciImage, ciImage.applyingFilter("CIColorInvert")] {
      for feature in detector.features(in: candidate) {
        if let qr = feature as? CIQRCodeFeature,
          let msg = qr.messageString?.trimmingCharacters(in: .whitespacesAndNewlines),
          !msg.isEmpty
        {
          return msg
        }
      }
    }
    return nil
  }

  /// Renders `image` with `.up` pixel orientation (and optional max width/height bounding box) and
  /// writes JPEG bytes into `<NSTemporaryDirectory()>/KesokuPickedMedia/<uuid>.jpg`.
  public nonisolated static func writeNormalizedJPEG(
    _ image: UIImage,
    quality: Int = 85,
    maxWidth: Int? = nil,
    maxHeight: Int? = nil,
    correctOrientation: Bool = true,
    into sandbox: KesokuSandboxPaths
  ) throws -> URL {
    let targetSize = scaledPixelSize(
      for: image, maxWidth: maxWidth, maxHeight: maxHeight)
    let normalized: UIImage
    if !correctOrientation && image.imageOrientation == .up && targetSize == image.size {
      normalized = image
    } else {
      let format = UIGraphicsImageRendererFormat.default()
      format.scale = 1.0
      format.opaque = true
      let renderer = UIGraphicsImageRenderer(size: targetSize, format: format)
      normalized = renderer.image { ctx in
        UIColor.white.setFill()
        ctx.fill(CGRect(origin: .zero, size: targetSize))
        image.draw(in: CGRect(origin: .zero, size: targetSize))
      }
    }
    let clampedQuality = CGFloat(min(100, max(10, quality))) / 100.0
    guard let jpeg = normalized.jpegData(compressionQuality: clampedQuality) else {
      throw CapacitorPluginError(
        "Unable to encode picked photo as JPEG", code: "IMAGE_ENCODE_FAILED")
    }
    let dest = try sandbox.makePickedMediaFileURL(ext: "jpg")
    try jpeg.write(to: dest, options: .atomic)
    return dest
  }

  private nonisolated static func scaledPixelSize(
    for image: UIImage, maxWidth: Int?, maxHeight: Int?
  ) -> CGSize {
    let rawW = max(1.0, image.size.width * image.scale)
    let rawH = max(1.0, image.size.height * image.scale)
    var scaleFactor = 1.0
    if let mw = maxWidth, mw > 0 {
      scaleFactor = min(scaleFactor, Double(mw) / rawW)
    }
    if let mh = maxHeight, mh > 0 {
      scaleFactor = min(scaleFactor, Double(mh) / rawH)
    }
    return CGSize(
      width: max(1.0, (rawW * scaleFactor).rounded()),
      height: max(1.0, (rawH * scaleFactor).rounded()))
  }

  private nonisolated static func galleryResultPayload(for fileURL: URL) -> [String: Any] {
    let absPath = fileURL.path
    return [
      "type": 0,
      "saved": false,
      "uri": "file://" + absPath,
      "path": "file://" + absPath,
      "webPath": CapacitorServer.convertFileSrc(absPath),
      "format": "jpeg",
    ]
  }

  private nonisolated static func singlePhotoPayload(
    for fileURL: URL, resultType: String
  ) throws -> [String: Any] {
    let absPath = fileURL.path
    var payload: [String: Any] = [
      "type": 0,
      "saved": false,
      "uri": "file://" + absPath,
      "path": "file://" + absPath,
      "webPath": CapacitorServer.convertFileSrc(absPath),
      "format": "jpeg",
    ]
    let lower = resultType.lowercased()
    if lower == "base64" || lower == "dataurl" {
      let b64 = try Data(contentsOf: fileURL).base64EncodedString()
      if lower == "base64" {
        payload["base64String"] = b64
      } else {
        payload["dataUrl"] = "data:image/jpeg;base64,\(b64)"
      }
    }
    return payload
  }

  public override func handle(_ call: CapacitorPluginCall) {
    switch call.methodName {
    case "chooseFromGallery", "pickImages":
      handleChooseFromGallery(call, legacyPhotosEnvelope: call.methodName == "pickImages")
    case "getPhoto", "takePhoto":
      handleGetPhoto(call)
    case "scanQRCode":
      handleScanQRCode(call)
    case "getLimitedLibraryPhotos", "pickLimitedLibraryPhotos":
      call.resolve(["photos": [[String: Any]]()])
    default:
      call.unimplemented()
    }
  }

  private func handleScanQRCode(_ call: CapacitorPluginCall) {
    // The Web layer passes its resolved UI locale; fall back to the synced `kesoku_ui_lang`.
    let lang = call.string("lang") ?? bridge?.uiLanguage
    lastQRScanLocalization = KesokuLocalizer.resolve(lang)
    if let testQrScanHandler {
      do {
        guard let value = try testQrScanHandler()?.trimmingCharacters(in: .whitespacesAndNewlines),
          !value.isEmpty
        else {
          call.reject(Self.cancelledMessage)
          return
        }
        call.resolve(["value": value, "format": "qr"])
      } catch {
        call.reject(error)
      }
      return
    }

    guard let presenter = bridge?.presentingViewController() else {
      call.reject("Unable to present QR scanner")
      return
    }

    if AVCaptureDevice.default(for: .video) != nil {
      let scanner = QRScannerViewController(lang: lang) { [weak self] outcome in
        self?.activeCoordinator = nil
        switch outcome {
        case .scanned(let text):
          call.resolve(["value": text, "format": "qr"])
        case .pickFromLibrary:
          self?.presentQRPhotoPicker(from: presenter, call: call, lang: lang)
        case .cancelled:
          call.reject(Self.cancelledMessage)
        }
      }
      scanner.modalPresentationStyle = .fullScreen
      activeCoordinator = scanner
      presenter.present(scanner, animated: true)
    } else {
      presentQRPhotoPicker(from: presenter, call: call, lang: lang)
    }
  }

  private func presentQRPhotoPicker(
    from presenter: UIViewController, call: CapacitorPluginCall, lang: String?
  ) {
    presentPHPicker(
      from: presenter,
      selectionLimit: 1,
      quality: 92,
      maxWidth: 1600,
      maxHeight: 1600,
      correctOrientation: true
    ) { [weak self] outcome in
      self?.activeCoordinator = nil
      switch outcome {
      case .cancelled:
        call.reject(Self.cancelledMessage)
      case .failure(let err):
        call.reject(err)
      case .files(let urls):
        guard let first = urls.first,
          let data = try? Data(contentsOf: first),
          let image = UIImage(data: data),
          let decoded = Self.decodeQRCode(from: image)
        else {
          call.reject(Self.localizedQRNotFoundMessage(lang: lang))
          return
        }
        call.resolve(["value": decoded, "format": "qr"])
      }
    }
  }

  private func handleChooseFromGallery(
    _ call: CapacitorPluginCall, legacyPhotosEnvelope: Bool
  ) {
    let allowMultiple =
      legacyPhotosEnvelope ? true : (call.bool("allowMultipleSelection") ?? false)
    let rawLimit = call.int("limit") ?? (allowMultiple ? 0 : 1)
    let selectionLimit = allowMultiple ? max(0, rawLimit) : 1
    let quality = call.int("quality") ?? 85
    let maxW = call.int("targetWidth") ?? call.int("width")
    let maxH = call.int("targetHeight") ?? call.int("height")
    let correctOrientation = call.bool("correctOrientation") ?? true

    if let testGalleryHandler {
      do {
        guard let images = try testGalleryHandler(selectionLimit, quality), !images.isEmpty else {
          call.reject(Self.cancelledMessage)
          return
        }
        let capped = selectionLimit > 0 ? Array(images.prefix(selectionLimit)) : images
        let items = try capped.map { img -> [String: Any] in
          let url = try Self.writeNormalizedJPEG(
            img, quality: quality, maxWidth: maxW, maxHeight: maxH,
            correctOrientation: correctOrientation, into: sandbox)
          return Self.galleryResultPayload(for: url)
        }
        call.resolve(legacyPhotosEnvelope ? ["photos": items] : ["results": items])
      } catch {
        call.reject(error)
      }
      return
    }

    guard let presenter = bridge?.presentingViewController() else {
      call.reject("Unable to present photo picker")
      return
    }
    presentPHPicker(
      from: presenter,
      selectionLimit: selectionLimit,
      quality: quality,
      maxWidth: maxW,
      maxHeight: maxH,
      correctOrientation: correctOrientation
    ) { [weak self] outcome in
      self?.activeCoordinator = nil
      switch outcome {
      case .cancelled:
        call.reject(Self.cancelledMessage)
      case .failure(let err):
        call.reject(err)
      case .files(let urls):
        let items = urls.map(Self.galleryResultPayload(for:))
        call.resolve(legacyPhotosEnvelope ? ["photos": items] : ["results": items])
      }
    }
  }

  private func handleGetPhoto(_ call: CapacitorPluginCall) {
    let quality = call.int("quality") ?? 90
    let maxW = call.int("targetWidth") ?? call.int("width")
    let maxH = call.int("targetHeight") ?? call.int("height")
    let correctOrientation = call.bool("correctOrientation") ?? true
    let resultType = call.string("resultType") ?? "uri"
    let defaultSource = call.methodName == "takePhoto" ? "CAMERA" : "PROMPT"
    let source = (call.string("source") ?? defaultSource).uppercased()
    let direction = (call.string("cameraDirection") ?? call.string("direction") ?? "REAR")
      .uppercased()

    if let testPhotoHandler {
      do {
        guard let img = try testPhotoHandler(source, quality) else {
          call.reject(Self.cancelledMessage)
          return
        }
        let url = try Self.writeNormalizedJPEG(
          img, quality: quality, maxWidth: maxW, maxHeight: maxH,
          correctOrientation: correctOrientation, into: sandbox)
        call.resolve(try Self.singlePhotoPayload(for: url, resultType: resultType))
      } catch {
        call.reject(error)
      }
      return
    }

    if source == "CAMERA" {
      let status = cameraAuthorizationStatus()
      if status == .denied || status == .restricted {
        call.reject("User denied access to camera", code: "OS-PLUG-CAMR-0003")
        return
      }
    }

    guard let presenter = bridge?.presentingViewController() else {
      call.reject("Unable to present camera picker")
      return
    }

    let wantsCamera = (source == "CAMERA" || source == "PROMPT")
    if wantsCamera && UIImagePickerController.isSourceTypeAvailable(.camera) {
      let picker = UIImagePickerController()
      picker.sourceType = .camera
      picker.mediaTypes = [UTType.image.identifier]
      picker.allowsEditing =
        (call.bool("allowEditing") ?? false) || (call.string("editable") == "in-app")
      if direction == "FRONT", UIImagePickerController.isCameraDeviceAvailable(.front) {
        picker.cameraDevice = .front
      } else if UIImagePickerController.isCameraDeviceAvailable(.rear) {
        picker.cameraDevice = .rear
      }
      let delegate = CameraPickerDelegate(
        sandbox: sandbox, quality: quality, maxWidth: maxW, maxHeight: maxH,
        correctOrientation: correctOrientation
      ) { [weak self] outcome in
        self?.activeCoordinator = nil
        switch outcome {
        case .cancelled:
          call.reject(Self.cancelledMessage)
        case .failure(let err):
          call.reject(err)
        case .files(let urls):
          guard let first = urls.first else {
            call.reject(Self.cancelledMessage)
            return
          }
          do {
            call.resolve(try Self.singlePhotoPayload(for: first, resultType: resultType))
          } catch {
            call.reject(error)
          }
        }
      }
      picker.delegate = delegate
      activeCoordinator = delegate
      presenter.present(picker, animated: true)
    } else {
      presentPHPicker(
        from: presenter,
        selectionLimit: 1,
        quality: quality,
        maxWidth: maxW,
        maxHeight: maxH,
        correctOrientation: correctOrientation
      ) { [weak self] outcome in
        self?.activeCoordinator = nil
        switch outcome {
        case .cancelled:
          call.reject(Self.cancelledMessage)
        case .failure(let err):
          call.reject(err)
        case .files(let urls):
          guard let first = urls.first else {
            call.reject(Self.cancelledMessage)
            return
          }
          do {
            call.resolve(try Self.singlePhotoPayload(for: first, resultType: resultType))
          } catch {
            call.reject(error)
          }
        }
      }
    }
  }

  fileprivate enum PickerOutcome {
    case files([URL])
    case cancelled
    case failure(Error)
  }

  private func presentPHPicker(
    from presenter: UIViewController,
    selectionLimit: Int,
    quality: Int,
    maxWidth: Int?,
    maxHeight: Int?,
    correctOrientation: Bool,
    completion: @escaping @MainActor (PickerOutcome) -> Void
  ) {
    var config = PHPickerConfiguration(photoLibrary: .shared())
    config.filter = .images
    config.selectionLimit = selectionLimit
    config.preferredAssetRepresentationMode = .current
    let picker = PHPickerViewController(configuration: config)
    let delegate = PhotoPickerDelegate(
      sandbox: sandbox,
      quality: quality,
      maxWidth: maxWidth,
      maxHeight: maxHeight,
      correctOrientation: correctOrientation,
      completion: completion)
    picker.delegate = delegate
    activeCoordinator = delegate
    presenter.present(picker, animated: true)
  }
}

@MainActor
private final class PhotoPickerDelegate: NSObject, PHPickerViewControllerDelegate {
  let sandbox: KesokuSandboxPaths
  let quality: Int
  let maxWidth: Int?
  let maxHeight: Int?
  let correctOrientation: Bool
  let completion: @MainActor (CameraPlugin.PickerOutcome) -> Void

  init(
    sandbox: KesokuSandboxPaths,
    quality: Int,
    maxWidth: Int?,
    maxHeight: Int?,
    correctOrientation: Bool,
    completion: @escaping @MainActor (CameraPlugin.PickerOutcome) -> Void
  ) {
    self.sandbox = sandbox
    self.quality = quality
    self.maxWidth = maxWidth
    self.maxHeight = maxHeight
    self.correctOrientation = correctOrientation
    self.completion = completion
  }

  nonisolated func picker(
    _ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]
  ) {
    let pickerBox = UncheckedBox(picker)
    let providers = results.map { UncheckedBox($0.itemProvider) }
    let sandbox = self.sandbox
    let quality = self.quality
    let maxWidth = self.maxWidth
    let maxHeight = self.maxHeight
    let correctOrientation = self.correctOrientation

    onMain { [self] in
      pickerBox.value.dismiss(animated: true)
      guard !providers.isEmpty else {
        completion(.cancelled)
        return
      }
      DispatchQueue.global(qos: .userInitiated).async {
        var staged: [URL] = []
        var firstError: Error?
        let group = DispatchGroup()
        let lock = NSLock()
        var ordered = [Int: URL]()

        for (index, box) in providers.enumerated() {
          let provider = box.value
          guard provider.canLoadObject(ofClass: UIImage.self) else { continue }
          group.enter()
          provider.loadObject(ofClass: UIImage.self) { object, err in
            defer { group.leave() }
            if let image = object as? UIImage {
              do {
                let url = try CameraPlugin.writeNormalizedJPEG(
                  image,
                  quality: quality,
                  maxWidth: maxWidth,
                  maxHeight: maxHeight,
                  correctOrientation: correctOrientation,
                  into: sandbox)
                lock.lock()
                ordered[index] = url
                lock.unlock()
              } catch {
                lock.lock()
                if firstError == nil { firstError = error }
                lock.unlock()
              }
            } else if let err {
              lock.lock()
              if firstError == nil { firstError = err }
              lock.unlock()
            }
          }
        }

        group.wait()
        for idx in 0..<providers.count {
          if let u = ordered[idx] { staged.append(u) }
        }
        let finalURLs = staged
        let finalError = firstError
        onMain { [self] in
          if !finalURLs.isEmpty {
            completion(.files(finalURLs))
          } else if let finalError {
            completion(.failure(finalError))
          } else {
            completion(.cancelled)
          }
        }
      }
    }
  }
}

@MainActor
private final class CameraPickerDelegate: NSObject, UIImagePickerControllerDelegate,
  UINavigationControllerDelegate
{
  let sandbox: KesokuSandboxPaths
  let quality: Int
  let maxWidth: Int?
  let maxHeight: Int?
  let correctOrientation: Bool
  let completion: @MainActor (CameraPlugin.PickerOutcome) -> Void

  init(
    sandbox: KesokuSandboxPaths,
    quality: Int,
    maxWidth: Int?,
    maxHeight: Int?,
    correctOrientation: Bool,
    completion: @escaping @MainActor (CameraPlugin.PickerOutcome) -> Void
  ) {
    self.sandbox = sandbox
    self.quality = quality
    self.maxWidth = maxWidth
    self.maxHeight = maxHeight
    self.correctOrientation = correctOrientation
    self.completion = completion
  }

  func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
    picker.dismiss(animated: true)
    completion(.cancelled)
  }

  func imagePickerController(
    _ picker: UIImagePickerController,
    didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
  ) {
    picker.dismiss(animated: true)
    let image = (info[.editedImage] as? UIImage) ?? (info[.originalImage] as? UIImage)
    guard let image else {
      completion(.cancelled)
      return
    }
    do {
      let url = try CameraPlugin.writeNormalizedJPEG(
        image,
        quality: quality,
        maxWidth: maxWidth,
        maxHeight: maxHeight,
        correctOrientation: correctOrientation,
        into: sandbox)
      completion(.files([url]))
    } catch {
      completion(.failure(error))
    }
  }
}

@MainActor
private final class QRScannerViewController: UIViewController,
  AVCaptureMetadataOutputObjectsDelegate
{
  enum Outcome {
    case scanned(String)
    case pickFromLibrary
    case cancelled
  }

  private let completion: @MainActor (Outcome) -> Void
  private let lang: String?
  private let session = AVCaptureSession()
  private var previewLayer: AVCaptureVideoPreviewLayer?
  private var didFinish = false

  init(lang: String?, completion: @escaping @MainActor (Outcome) -> Void) {
    self.lang = lang
    self.completion = completion
    super.init(nibName: nil, bundle: nil)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .black
    let strings = CameraPlugin.qrScannerStrings(lang: lang)

    let preview = AVCaptureVideoPreviewLayer(session: session)
    preview.videoGravity = .resizeAspectFill
    preview.frame = view.bounds
    view.layer.addSublayer(preview)
    previewLayer = preview

    let reticle = UIView()
    reticle.translatesAutoresizingMaskIntoConstraints = false
    reticle.layer.borderColor = UIColor.white.withAlphaComponent(0.9).cgColor
    reticle.layer.borderWidth = 2.5
    reticle.layer.cornerRadius = 22
    reticle.backgroundColor = .clear
    view.addSubview(reticle)

    let hintLabel = UILabel()
    hintLabel.translatesAutoresizingMaskIntoConstraints = false
    hintLabel.text = strings.hint
    hintLabel.textColor = .white
    hintLabel.font = .systemFont(ofSize: 15, weight: .semibold)
    hintLabel.textAlignment = .center
    view.addSubview(hintLabel)

    let cancelBtn = UIButton(type: .system)
    cancelBtn.translatesAutoresizingMaskIntoConstraints = false
    cancelBtn.setTitle(strings.cancel, for: .normal)
    cancelBtn.setTitleColor(.white, for: .normal)
    cancelBtn.titleLabel?.font = .systemFont(ofSize: 16, weight: .semibold)
    cancelBtn.backgroundColor = UIColor.black.withAlphaComponent(0.55)
    cancelBtn.layer.cornerRadius = 18
    cancelBtn.contentEdgeInsets = UIEdgeInsets(top: 8, left: 16, bottom: 8, right: 16)
    cancelBtn.addTarget(self, action: #selector(onCancel), for: .touchUpInside)
    view.addSubview(cancelBtn)

    let libraryBtn = UIButton(type: .system)
    libraryBtn.translatesAutoresizingMaskIntoConstraints = false
    libraryBtn.setTitle("🖼️ " + strings.library, for: .normal)
    libraryBtn.setTitleColor(.white, for: .normal)
    libraryBtn.titleLabel?.font = .systemFont(ofSize: 15, weight: .semibold)
    libraryBtn.backgroundColor = UIColor.white.withAlphaComponent(0.18)
    libraryBtn.layer.cornerRadius = 20
    libraryBtn.contentEdgeInsets = UIEdgeInsets(top: 11, left: 20, bottom: 11, right: 20)
    libraryBtn.addTarget(self, action: #selector(onPickFromLibrary), for: .touchUpInside)
    view.addSubview(libraryBtn)

    NSLayoutConstraint.activate([
      reticle.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      reticle.centerYAnchor.constraint(equalTo: view.centerYAnchor, constant: -20),
      reticle.widthAnchor.constraint(equalToConstant: 248),
      reticle.heightAnchor.constraint(equalToConstant: 248),

      hintLabel.topAnchor.constraint(equalTo: reticle.bottomAnchor, constant: 20),
      hintLabel.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 24),
      hintLabel.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -24),

      cancelBtn.topAnchor.constraint(
        equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 12),
      cancelBtn.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 16),

      libraryBtn.bottomAnchor.constraint(
        equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -28),
      libraryBtn.centerXAnchor.constraint(equalTo: view.centerXAnchor),
    ])

    configureCaptureSession()
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    previewLayer?.frame = view.bounds
  }

  private func configureCaptureSession() {
    guard let device = AVCaptureDevice.default(for: .video),
      let input = try? AVCaptureDeviceInput(device: device),
      session.canAddInput(input)
    else { return }
    session.addInput(input)

    let output = AVCaptureMetadataOutput()
    guard session.canAddOutput(output) else { return }
    session.addOutput(output)
    output.setMetadataObjectsDelegate(self, queue: .main)
    if output.availableMetadataObjectTypes.contains(.qr) {
      output.metadataObjectTypes = [.qr]
    }
    let sessionBox = UncheckedBox(session)
    DispatchQueue.global(qos: .userInitiated).async {
      sessionBox.value.startRunning()
    }
  }

  private func finish(_ outcome: Outcome) {
    guard !didFinish else { return }
    didFinish = true
    let sessionBox = UncheckedBox(session)
    DispatchQueue.global(qos: .userInitiated).async {
      if sessionBox.value.isRunning {
        sessionBox.value.stopRunning()
      }
    }
    dismiss(animated: true) { [completion] in
      completion(outcome)
    }
  }

  @objc private func onCancel() {
    finish(.cancelled)
  }

  @objc private func onPickFromLibrary() {
    finish(.pickFromLibrary)
  }

  nonisolated func metadataOutput(
    _ output: AVCaptureMetadataOutput,
    didOutput metadataObjects: [AVMetadataObject],
    from connection: AVCaptureConnection
  ) {
    for obj in metadataObjects {
      if let codeObj = obj as? AVMetadataMachineReadableCodeObject,
        codeObj.type == .qr,
        let raw = codeObj.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
        !raw.isEmpty
      {
        onMain { [weak self] in
          self?.finish(.scanned(raw))
        }
        return
      }
    }
  }
}
