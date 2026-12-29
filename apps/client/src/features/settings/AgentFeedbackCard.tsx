import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { createPortal } from 'react-dom';
import { Sheet, UiIcon, useT } from '@kesoku/ui';
import { APP_VERSION } from '../../lib/client';
import { actions } from '../../lib/store';
import { launchFeedbackEmail } from '../../native/feedback';
import { getPlatform, isNative } from '../../native/platform';
import {
  AGENT_FEEDBACK_EMAIL_PLACEHOLDER,
  AGENT_FEEDBACK_MAX_IMAGE_BYTES,
  buildAgentFeedbackEmail,
  buildAgentFeedbackSubject,
  deriveFeedbackSummary,
  isValidFeedbackEmail,
  readAgentFeedbackAttachment,
  readAgentFeedbackEmail,
  writeAgentFeedbackEmail,
  type AgentFeedbackAttachment,
} from './agentFeedback';
import { exportRecentWebLogs } from './webDiagLog';

function runtimeOsHint(): string | undefined {
  if (typeof navigator === 'undefined') return undefined;
  const p = navigator.platform?.trim();
  return p || undefined;
}

/** Settings card + Sheet dialog to configure a local Agent feedback email and send feedback. */
export function AgentFeedbackCard() {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [savedEmail, setSavedEmail] = useState<string>(() => readAgentFeedbackEmail());
  const [email, setEmail] = useState<string>(() => readAgentFeedbackEmail());
  const [summary, setSummary] = useState('');
  const [details, setDetails] = useState('');
  const [attachment, setAttachment] = useState<AgentFeedbackAttachment | undefined>(undefined);
  const [includeLogs, setIncludeLogs] = useState(true);
  const [readingImage, setReadingImage] = useState(false);
  const [sending, setSending] = useState(false);
  const [emailError, setEmailError] = useState<string | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  const emailInputRef = useRef<HTMLInputElement | null>(null);
  const summaryInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const mountedRef = useRef(true);
  const sendingRef = useRef(false);
  const readingImageRef = useRef(false);
  const sendSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      openRef.current = false;
      sendingRef.current = false;
      readingImageRef.current = false;
    };
  }, []);

  const openSheet = () => {
    const current = readAgentFeedbackEmail();
    setSavedEmail(current);
    setEmail(current);
    setEmailError(null);
    setSummaryError(null);
    openRef.current = true;
    setOpen(true);
  };

  const closeSheet = () => {
    openRef.current = false;
    sendSeqRef.current += 1;
    setOpen(false);
    setEmailError(null);
    setSummaryError(null);
  };

  useEffect(() => {
    if (!open) return;
    const focusTimer = setTimeout(() => {
      const target = isValidFeedbackEmail(email) ? summaryInputRef.current : emailInputRef.current;
      target?.focus({ preventScroll: true });
    }, 40);
    return () => clearTimeout(focusTimer);
    // Focus only when the sheet transitions open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const handleSaveEmail = () => {
    if (!openRef.current || sendingRef.current) return;
    const trimmed = email.trim();
    if (trimmed === '') {
      writeAgentFeedbackEmail('');
      setSavedEmail('');
      setEmail('');
      setEmailError(null);
      actions.toast(tr('settings.feedbackEmailCleared'));
      return;
    }
    if (!isValidFeedbackEmail(trimmed)) {
      setEmailError(tr('settings.feedbackEmailInvalid'));
      emailInputRef.current?.focus();
      return;
    }
    const persisted = writeAgentFeedbackEmail(trimmed);
    setSavedEmail(persisted);
    setEmail(persisted);
    setEmailError(null);
    actions.toast(tr('settings.feedbackEmailSaved'));
  };

  const handleImageChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const input = e.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (!file || readingImageRef.current || sendingRef.current) return;
    if (file.type && !file.type.startsWith('image/')) {
      actions.toast(tr('settings.feedbackImageInvalid'), 'error');
      return;
    }
    if (file.size > AGENT_FEEDBACK_MAX_IMAGE_BYTES) {
      actions.toast(tr('settings.feedbackImageTooLarge'), 'error');
      return;
    }
    readingImageRef.current = true;
    setReadingImage(true);
    try {
      const picked = await readAgentFeedbackAttachment(file);
      if (!mountedRef.current) return;
      setAttachment(picked);
      setSummaryError(null);
    } catch (err) {
      if (mountedRef.current) {
        actions.toast(err instanceof Error ? err.message : String(err), 'error');
      }
    } finally {
      readingImageRef.current = false;
      if (mountedRef.current) setReadingImage(false);
    }
  };

  const handleSend = async () => {
    if (!openRef.current || sendingRef.current || readingImageRef.current) return;
    const trimmedEmail = email.trim();
    if (!isValidFeedbackEmail(trimmedEmail)) {
      setEmailError(tr('settings.feedbackEmailInvalid'));
      emailInputRef.current?.focus();
      return;
    }
    if (summary.trim().length === 0 && details.trim().length === 0 && !attachment) {
      setSummaryError(tr('settings.feedbackSummaryRequired'));
      summaryInputRef.current?.focus();
      return;
    }

    const seq = ++sendSeqRef.current;
    sendingRef.current = true;
    setSending(true);
    try {
      const persisted = writeAgentFeedbackEmail(trimmedEmail);
      setSavedEmail(persisted);
      setEmail(persisted);
      setEmailError(null);
      setSummaryError(null);

      const attachLogsInNative = isNative() && includeLogs;
      const feedback = buildAgentFeedbackEmail(
        {
          email: persisted,
          summary,
          details,
          version: APP_VERSION,
          platform: getPlatform(),
          os: runtimeOsHint(),
          includeLogs: attachLogsInNative,
          defaultSummary: tr('settings.feedbackDefaultSummary'),
        },
        attachment,
      );

      const webLogText = attachLogsInNative ? exportRecentWebLogs() : undefined;

      const result = await launchFeedbackEmail({
        ...feedback,
        includeLogs,
        ...(webLogText ? { webLogText } : {}),
      });
      if (!mountedRef.current || !openRef.current || sendSeqRef.current !== seq) return;
      if (!result.ok) return;
      if (result.mode === 'share' && result.copiedRecipient) {
        actions.toast(tr('settings.feedbackGmailShareCopied'));
      } else if (result.attachmentDropped) {
        actions.toast(tr('settings.feedbackWebAttachmentNote'));
      } else {
        actions.toast(tr('settings.feedbackLaunched'));
      }
      setSummary('');
      setDetails('');
      setAttachment(undefined);
      closeSheet();
    } catch (err) {
      if (!mountedRef.current || !openRef.current || sendSeqRef.current !== seq) return;
      const raw = err instanceof Error ? err.message : String(err);
      actions.toast(/no email app|no installed app/i.test(raw) ? tr('settings.feedbackNoMailApp') : raw, 'error');
    } finally {
      sendingRef.current = false;
      if (mountedRef.current) setSending(false);
    }
  };

  const defaultSummary = tr('settings.feedbackDefaultSummary');
  const previewSummary = deriveFeedbackSummary(summary, details, defaultSummary);
  const previewSubject = buildAgentFeedbackSubject(previewSummary, APP_VERSION, details, defaultSummary);

  const sheetNode = (
    <Sheet open={open} onClose={closeSheet} title={tr('settings.feedbackDialogTitle')} className="k-fb-sheet">
      <div className="k-fb-form" data-testid="agent-feedback-dialog">
        <div className="k-fb-field">
          <label htmlFor="k-fb-email">{tr('settings.feedbackEmailLabel')}</label>
          <input
            id="k-fb-email"
            ref={emailInputRef}
            type="email"
            autoComplete="email"
            className={'k-fb-input' + (emailError ? ' is-error' : '')}
            placeholder={AGENT_FEEDBACK_EMAIL_PLACEHOLDER}
            disabled={sending}
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              if (emailError) setEmailError(null);
            }}
            data-testid="agent-feedback-email-input"
          />
          {emailError ? (
            <p className="k-fb-error" role="alert" data-testid="agent-feedback-email-error">
              {emailError}
            </p>
          ) : (
            <p className="k-fb-help">{tr('settings.feedbackEmailHelp')}</p>
          )}
        </div>

        <div className="k-fb-field">
          <label htmlFor="k-fb-summary">{tr('settings.feedbackSummaryLabel')}</label>
          <input
            id="k-fb-summary"
            ref={summaryInputRef}
            type="text"
            className={'k-fb-input' + (summaryError ? ' is-error' : '')}
            placeholder={tr('settings.feedbackSummaryPlaceholder')}
            disabled={sending}
            value={summary}
            onChange={(e) => {
              setSummary(e.target.value);
              if (summaryError) setSummaryError(null);
            }}
            data-testid="agent-feedback-summary-input"
          />
          {summaryError && (
            <p className="k-fb-error" role="alert" data-testid="agent-feedback-summary-error">
              {summaryError}
            </p>
          )}
        </div>

        <div className="k-fb-field">
          <label htmlFor="k-fb-details">{tr('settings.feedbackDetailsLabel')}</label>
          <textarea
            id="k-fb-details"
            rows={4}
            className="k-fb-textarea"
            placeholder={tr('settings.feedbackDetailsPlaceholder')}
            disabled={sending}
            value={details}
            onChange={(e) => {
              setDetails(e.target.value);
              if (summaryError) setSummaryError(null);
            }}
            data-testid="agent-feedback-details-input"
          />
          <p className="k-fb-help k-fb-subject-preview" data-testid="agent-feedback-subject-preview">
            {tr('settings.feedbackSubjectPreview', { subject: previewSubject })}
          </p>
        </div>

        <div className="k-fb-field" data-testid="agent-feedback-image">
          <span className="k-fb-label">{tr('settings.feedbackImageLabel')}</span>
          <input
            ref={imageInputRef}
            type="file"
            accept="image/*"
            hidden
            onChange={(e) => void handleImageChange(e)}
            data-testid="agent-feedback-image-input"
          />
          <div className="k-fb-image-row">
            <button
              type="button"
              className="k-btn k-btn-sm k-btn-ghost"
              disabled={readingImage || sending}
              onClick={() => imageInputRef.current?.click()}
              data-testid="agent-feedback-add-image-btn"
            >
              <UiIcon name={attachment ? 'refresh' : 'image'} size={15} />
              {attachment ? tr('settings.feedbackChangeImage') : tr('settings.feedbackAddImage')}
            </button>
            {attachment && (
              <span className="k-fb-image-chip">
                <span className="k-fb-image-name" data-testid="agent-feedback-image-name" title={attachment.name}>
                  {attachment.name}
                </span>
                <button
                  type="button"
                  className="k-fb-chip-remove"
                  aria-label={tr('settings.feedbackRemoveImage')}
                  title={tr('settings.feedbackRemoveImage')}
                  disabled={sending}
                  onClick={() => setAttachment(undefined)}
                  data-testid="agent-feedback-remove-image-btn"
                >
                  <UiIcon name="close" size={14} />
                </button>
              </span>
            )}
          </div>
          <p className="k-fb-help">{tr('settings.feedbackImageHelp')}</p>
        </div>

        <label className="k-fb-logs-toggle" data-testid="agent-feedback-include-logs-row">
          <span className="k-fb-logs-copy">
            <span className="k-fb-label">{tr('settings.feedbackIncludeLogs')}</span>
            <span className="k-fb-help">{tr('settings.feedbackIncludeLogsHelp')}</span>
          </span>
          <input
            type="checkbox"
            checked={includeLogs}
            disabled={sending}
            onChange={(e) => setIncludeLogs(e.target.checked)}
            aria-label={tr('settings.feedbackIncludeLogs')}
            data-testid="agent-feedback-include-logs"
          />
        </label>

        <div className="k-fb-actions">
          <button type="button" className="k-btn k-btn-sm k-btn-ghost" onClick={closeSheet}>
            {tr('common.cancel')}
          </button>
          <button
            type="button"
            className="k-btn k-btn-sm k-btn-ghost"
            disabled={sending}
            onClick={handleSaveEmail}
            data-testid="save-agent-feedback-email-btn"
          >
            {tr('settings.feedbackSaveEmail')}
          </button>
          <button
            type="button"
            className="k-btn k-btn-sm k-btn-primary"
            disabled={sending || readingImage}
            aria-busy={sending || undefined}
            onClick={() => void handleSend()}
            data-testid="send-agent-feedback-btn"
          >
            <UiIcon name="send" size={14} /> {tr('settings.feedbackSendBtn')}
          </button>
        </div>
      </div>
    </Sheet>
  );

  return (
    <section className="k-set-card" data-testid="settings-agent-feedback-card">
      <div className="k-set-card-head">
        <h2>
          <UiIcon name="send" size={20} /> {tr('settings.feedbackTitle')}
        </h2>
        <button
          type="button"
          className="k-btn k-btn-sm k-btn-primary k-fb-open-btn"
          onClick={openSheet}
          data-testid="open-agent-feedback-btn"
        >
          <UiIcon name="send" size={14} /> {tr('settings.feedbackOpenBtn')}
        </button>
      </div>
      <p className="k-set-note" data-testid="agent-feedback-status">
        {savedEmail
          ? tr('settings.feedbackStatusConfigured', { email: savedEmail })
          : tr('settings.feedbackStatusUnconfigured')}
      </p>
      {typeof document !== 'undefined' ? createPortal(sheetNode, document.body) : sheetNode}
    </section>
  );
}
