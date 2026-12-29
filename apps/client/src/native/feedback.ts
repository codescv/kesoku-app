import { registerPlugin } from '@capacitor/core';
import type { AgentFeedbackEmail } from '../features/settings/agentFeedback';
import { recordWebDiag } from '../features/settings/webDiagLog';
import { isNative } from './platform';

export interface SendFeedbackEmailOptions {
  email: string;
  subject: string;
  body: string;
  fileName?: string;
  mimeType?: string;
  base64?: string;
  includeLogs?: boolean;
  webLogText?: string;
}

export interface SendFeedbackEmailResult {
  ok: boolean;
  mode?: 'email' | 'chooser' | 'share' | 'mailto' | 'cancelled';
  copiedRecipient?: boolean;
  attachmentDropped?: boolean;
}

export interface KesokuFeedbackPlugin {
  sendFeedbackEmail(options: SendFeedbackEmailOptions): Promise<SendFeedbackEmailResult | void>;
}

export interface LaunchFeedbackResult {
  ok: boolean;
  mode: 'email' | 'chooser' | 'share' | 'mailto' | 'cancelled';
  copiedRecipient?: boolean;
  attachmentDropped?: boolean;
}

const NativeFeedback = registerPlugin<KesokuFeedbackPlugin>('KesokuFeedback');
let inFlightFeedbackLaunch: Promise<LaunchFeedbackResult> | null = null;

function isUnimplementedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return code === 'UNIMPLEMENTED' || (typeof message === 'string' && /not implemented/i.test(message));
}

function triggerMailtoAnchor(mailtoUrl: string): void {
  if (typeof document === 'undefined') return;
  const anchor = document.createElement('a');
  anchor.href = mailtoUrl;
  anchor.rel = 'noopener noreferrer';
  anchor.click();
}

/**
 * Launch an Agent Feedback email draft.
 *
 * On native Android/iOS (`KesokuFeedback.sendFeedbackEmail`), opens the system email composer with
 * any optional image and/or recent diagnostic log attachment when `hasImage || includeLogs`.
 * When neither image nor logs are attached, on web, or on older native shells returning
 * `UNIMPLEMENTED`, opens a `mailto:` link via an anchor click.
 */
export async function launchFeedbackEmail(feedback: AgentFeedbackEmail): Promise<LaunchFeedbackResult> {
  if (!feedback.mailtoUrl.startsWith('mailto:')) {
    throw new Error('Invalid feedback mailto URL');
  }
  if (inFlightFeedbackLaunch) {
    return { ok: false, mode: 'cancelled' };
  }

  const run = (async (): Promise<LaunchFeedbackResult> => {
    const attachment = feedback.attachment;
    const includeLogs = feedback.includeLogs ?? true;
    if (isNative() && (Boolean(attachment) || includeLogs)) {
      try {
        const res = await NativeFeedback.sendFeedbackEmail({
          email: feedback.email,
          subject: feedback.subject,
          body: feedback.body,
          ...(attachment
            ? {
                fileName: attachment.name,
                mimeType: attachment.type,
                base64: attachment.base64,
              }
            : {}),
          includeLogs,
          ...(includeLogs && feedback.webLogText ? { webLogText: feedback.webLogText } : {}),
        });
        if (res && res.ok === false) {
          return { ok: false, mode: res.mode === 'cancelled' ? 'cancelled' : 'email' };
        }
        const mode: LaunchFeedbackResult['mode'] =
          res?.mode === 'chooser' || res?.mode === 'share' || res?.mode === 'mailto'
            ? res.mode
            : 'email';
        return {
          ok: true,
          mode,
          ...(res?.copiedRecipient ? { copiedRecipient: true } : {}),
          ...(res?.attachmentDropped ? { attachmentDropped: true } : {}),
        };
      } catch (error) {
        if (!isUnimplementedError(error)) {
          recordWebDiag('BRIDGE', `KesokuFeedback.sendFeedbackEmail failed: ${error instanceof Error ? error.message : String(error)}`);
          throw error;
        }
        recordWebDiag('BRIDGE', 'KesokuFeedback.sendFeedbackEmail unimplemented; falling back to mailto');
      }
    }

    triggerMailtoAnchor(feedback.mailtoUrl);
    return {
      ok: true,
      mode: 'mailto',
      ...(attachment ? { attachmentDropped: true } : {}),
    };
  })();

  inFlightFeedbackLaunch = run;
  try {
    return await run;
  } finally {
    if (inFlightFeedbackLaunch === run) inFlightFeedbackLaunch = null;
  }
}
