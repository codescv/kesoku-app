export { getPlatform, isNative, type Platform } from './platform';
export { secureStore, type SecureStore } from './secureStore';
export { speak, stop as stopSpeaking, isTtsAvailable, type SpeakOptions, type SpeakResult } from './tts';
export { onDeepLink, parseDeepLink, type DeepLink, type DeepLinkModeId } from './deeplinks';
export {
  ensureCameraPermission,
  isCameraCancelError,
  isCameraPermissionError,
  isCameraUnavailableError,
  pickImages,
  supportsDesktopLiveCamera,
  type PickImagesOptions,
} from './camera';
export { hapticTap } from './haptics';
export {
  buildLookupUrl,
  copyText,
  lookupTerm,
  resetSelectionBridgeState,
  setSystemMenuSuppressed,
  shareText,
  type KesokuSelectionPlugin,
  type LookupTermResult,
  type SelectionAnchorRect,
  type ShareTextOptions,
  type ShareTextResult,
} from './selection';
export {
  downloadAndInstallApk,
  installApkFile,
  onApkDownloadProgress,
  onApkInstallResumed,
  type ApkDownloadProgressEvent,
  type ApkInstallResult,
  type ApkInstallResumedEvent,
  type KesokuUpdaterPlugin,
} from './updater';
export {
  launchFeedbackEmail,
  type KesokuFeedbackPlugin,
  type LaunchFeedbackResult,
  type SendFeedbackEmailOptions,
  type SendFeedbackEmailResult,
} from './feedback';
