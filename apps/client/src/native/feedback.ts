import { registerPlugin } from '@capacitor/core';
import type { AgentFeedbackEmail } from '../features/settings/agentFeedback';
import { isNative } from './platform';

export interface SendFeedbackEmailOptions {
  email: string;
  subject: string;
  body: string;
  fileName?: string;
  mimeType?: string;
  base64?: string;
}

export interface SendFeedbackEmailResult {
  ok: boolean;
  mode?: 'email' | 'chooser' | 'cancelled';
  attachmentDropped?: boolean;
}

export interface KesokuFeedbackPlugin {
  sendFeedbackEmail(options: SendFeedbackEmailOptions): Promise<SendFeedbackEmailResult>;
}

export interface LaunchFeedbackResult {
  ok: boolean;
  mode: 'email' | 'chooser' | 'mailto' | 'cancelled';
  attachmentDropped?: boolean;
}

const NativeFeedback = registerPlugin<KesokuFeedbackPlugin>('KesokuFeedback');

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
 * any optional image attachment. On web (or older native shells returning `UNIMPLEMENTED`), opens a
 * `mailto:` link via an anchor click.
 */
export async function launchFeedbackEmail(feedback: AgentFeedbackEmail): Promise<LaunchFeedbackResult> {
  if (!feedback.mailtoUrl.startsWith('mailto:')) {
    throw new Error('Invalid feedback mailto URL');
  }

  const attachment = feedback.attachment;
  if (isNative()) {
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
      });
      if (res && res.ok === false) {
        return { ok: false, mode: res.mode === 'cancelled' ? 'cancelled' : 'email' };
      }
      return {
        ok: true,
        mode: res?.mode === 'chooser' ? 'chooser' : 'email',
        ...(res?.attachmentDropped ? { attachmentDropped: true } : {}),
      };
    } catch (error) {
      if (!isUnimplementedError(error)) throw error;
    }
  }

  triggerMailtoAnchor(feedback.mailtoUrl);
  return {
    ok: true,
    mode: 'mailto',
    ...(attachment ? { attachmentDropped: true } : {}),
  };
}
