/** True when a keyboard event originates from an active IME composition session. */
export function isImeEvent(e: {
  isComposing?: boolean;
  key?: string;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; key?: string; keyCode?: number };
}): boolean {
  return Boolean(
    e.isComposing ||
      e.nativeEvent?.isComposing ||
      e.key === 'Process' ||
      e.nativeEvent?.key === 'Process' ||
      e.keyCode === 229 ||
      e.nativeEvent?.keyCode === 229,
  );
}
