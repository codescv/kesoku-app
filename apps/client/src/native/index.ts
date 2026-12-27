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
  type ApkDownloadAndInstallOptions,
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
export {
  getOtaStatus,
  getOtaSyncDisplay,
  NativeOta,
  notifyOtaAppReady,
  OTA_BOOT_SYNC_DELAY_MS,
  OTA_ERROR_RETRY_BACKOFF_MS,
  OTA_FOREGROUND_SYNC_COOLDOWN_MS,
  resetOtaClientState,
  resetOtaToBundled,
  subscribeOtaStatus,
  syncOtaInBackground,
  type KesokuOtaPlugin,
  type OtaListenerHandle,
  type OtaReadyResult,
  type OtaStatus,
  type OtaSyncDisplay,
  type OtaSyncPhase,
  type OtaSyncResult,
  type OtaSyncState,
} from './ota';
