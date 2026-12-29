import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { setUiLanguage } from '@kesoku/ui';

const nativeMock = vi.hoisted(() => ({
  isNative: false,
  sendFeedbackEmail: vi.fn(),
}));

vi.mock('@capacitor/core', async () => {
  const actual = await vi.importActual<typeof import('@capacitor/core')>('@capacitor/core');
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      getPlatform: () => (nativeMock.isNative ? 'android' : 'web'),
      isNativePlatform: () => nativeMock.isNative,
    },
    registerPlugin: (name: string) => {
      if (name === 'KesokuFeedback') {
        return { sendFeedbackEmail: nativeMock.sendFeedbackEmail };
      }
      return actual.registerPlugin(name);
    },
  };
});

vi.mock('../src/lib/client', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/client')>('../src/lib/client');
  return {
    ...actual,
    kesoku: {
      ...actual.kesoku,
      rpc: vi.fn().mockResolvedValue({ devices: [] }),
    },
  };
});

import {
  AGENT_FEEDBACK_EMAIL_STORAGE_KEY,
  AGENT_FEEDBACK_MAX_IMAGE_BYTES,
  buildAgentFeedbackBody,
  buildAgentFeedbackEmail,
  buildAgentFeedbackSubject,
  deriveFeedbackSummary,
  isValidFeedbackEmail,
  readAgentFeedbackAttachment,
  readAgentFeedbackEmail,
  sanitizeAttachmentName,
  writeAgentFeedbackEmail,
} from '../src/features/settings/agentFeedback';
import { recordWebDiag, resetWebDiagLogForTests } from '../src/features/settings/webDiagLog';
import { SettingsScreen } from '../src/features/settings/SettingsScreen';
import { APP_VERSION } from '../src/lib/client';
import { actions, useStore } from '../src/lib/store';

beforeEach(() => {
  actions.reset();
  resetWebDiagLogForTests();
  localStorage.removeItem(AGENT_FEEDBACK_EMAIL_STORAGE_KEY);
  nativeMock.isNative = false;
  nativeMock.sendFeedbackEmail.mockReset();
  setUiLanguage('zh-CN');
});

afterEach(() => {
  setUiLanguage('system');
  localStorage.removeItem(AGENT_FEEDBACK_EMAIL_STORAGE_KEY);
  vi.restoreAllMocks();
});

describe('agentFeedback helpers', () => {
  it('validates email addresses and rejects header-injection characters', () => {
    expect(isValidFeedbackEmail('agent@example.com')).toBe(true);
    expect(isValidFeedbackEmail('user+vibe@example.com')).toBe(true);
    expect(isValidFeedbackEmail('')).toBe(false);
    expect(isValidFeedbackEmail('not-an-email')).toBe(false);
    expect(isValidFeedbackEmail('user\r\n@example.com')).toBe(false);
    expect(isValidFeedbackEmail('user\0@example.com')).toBe(false);
    expect(isValidFeedbackEmail('Agent <agent@example.com>')).toBe(false);
  });

  it('persists and clears email strictly in localStorage with empty default', () => {
    expect(readAgentFeedbackEmail()).toBe('');
    expect(writeAgentFeedbackEmail('  agent+tag@example.com  ')).toBe('agent+tag@example.com');
    expect(readAgentFeedbackEmail()).toBe('agent+tag@example.com');
    expect(localStorage.getItem(AGENT_FEEDBACK_EMAIL_STORAGE_KEY)).toBe('agent+tag@example.com');
    expect(writeAgentFeedbackEmail('   ')).toBe('');
    expect(readAgentFeedbackEmail()).toBe('');
    expect(localStorage.getItem(AGENT_FEEDBACK_EMAIL_STORAGE_KEY)).toBeNull();
  });

  it('formats kesoku-prefixed subjects, bodies, and mailto URIs cleanly', () => {
    expect(deriveFeedbackSummary('  \n\t ', 'Line 1\nLine 2', '应用反馈')).toBe('Line 1');
    expect(buildAgentFeedbackSubject('Date\r\nCG\tblur', '0.1.58')).toBe('kesoku: [v0.1.58] Date CG blur');
    const mail = buildAgentFeedbackEmail({
      email: 'agent@example.com',
      summary: '日期模式转场反馈',
      details: '下一轮背景图模糊体验很好',
      version: '0.1.58',
      platform: 'android',
      os: 'Linux',
      attachmentName: '../dir/screen\nshot.png',
    });
    expect(mail.subject).toBe('kesoku: [v0.1.58] 日期模式转场反馈');
    expect(mail.body).toContain('下一轮背景图模糊体验很好');
    expect(mail.body).toContain('App: Kesoku v0.1.58');
    expect(mail.body).toContain('Platform: android · Linux');
    expect(mail.body).toContain('Attachment: screen shot.png');
    expect(mail.mailtoUrl.startsWith('mailto:agent@example.com?subject=')).toBe(true);
    expect(sanitizeAttachmentName('../../foo\x00bar.png')).toBe('foo bar.png');
  });

  it('reads image attachments as raw Base64 and rejects invalid type / oversized files', async () => {
    await expect(
      readAgentFeedbackAttachment(new File(['hello'], 'note.txt', { type: 'text/plain' })),
    ).rejects.toThrow('Unsupported image type');
    await expect(
      readAgentFeedbackAttachment({
        name: 'huge.png',
        type: 'image/png',
        size: AGENT_FEEDBACK_MAX_IMAGE_BYTES + 1,
      } as unknown as File),
    ).rejects.toThrow('Image exceeds 10 MB limit');

    const img = new File([new Uint8Array([137, 80, 78, 71])], 'screen.png', { type: 'image/png' });
    const parsed = await readAgentFeedbackAttachment(img);
    expect(parsed.name).toBe('screen.png');
    expect(parsed.type).toBe('image/png');
    expect(parsed.base64).toBe('iVBORw==');
  });
});

describe('SettingsScreen · AgentFeedbackCard', () => {
  it('saves/clears feedback email, persists across reloads, and focuses summary once email is configured', async () => {
    const first = render(<SettingsScreen onClose={() => {}} />);
    expect(screen.getByTestId('agent-feedback-status').textContent).toBe('设置 Agent 反馈邮箱并一键发送反馈');

    await act(async () => {
      fireEvent.click(screen.getByTestId('open-agent-feedback-btn'));
    });

    const emailInput = screen.getByTestId('agent-feedback-email-input') as HTMLInputElement;
    fireEvent.change(emailInput, { target: { value: 'invalid-email' } });
    fireEvent.click(screen.getByTestId('save-agent-feedback-email-btn'));
    expect(screen.getByTestId('agent-feedback-email-error').textContent).toBe('请输入有效的邮箱地址');

    fireEvent.change(emailInput, { target: { value: 'agent@example.com' } });
    fireEvent.click(screen.getByTestId('save-agent-feedback-email-btn'));
    expect(screen.queryByTestId('agent-feedback-email-error')).toBeNull();
    expect(screen.getByTestId('agent-feedback-status').textContent).toBe('发送反馈至 agent@example.com');
    first.unmount();

    // Re-mounting reads saved email from localStorage and focuses Title input on open.
    render(<SettingsScreen onClose={() => {}} />);
    expect(screen.getByTestId('agent-feedback-status').textContent).toBe('发送反馈至 agent@example.com');
    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId('open-agent-feedback-btn'));
    act(() => {
      vi.advanceTimersByTime(60);
    });
    vi.useRealTimers();
    expect(document.activeElement).toBe(screen.getByTestId('agent-feedback-summary-input'));
  });

  it('launches mailto on Web (showing attachment note when an image is attached)', async () => {
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const hrefs: string[] = [];
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: ElementCreationOptions) => {
      const el = origCreate(tag, options);
      if (tag.toLowerCase() === 'a') {
        const origClick = el.click.bind(el);
        el.click = () => {
          hrefs.push((el as HTMLAnchorElement).getAttribute('href') ?? '');
          origClick();
        };
      }
      return el;
    }) as typeof document.createElement);

    render(<SettingsScreen onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('open-agent-feedback-btn'));

    // Empty body/summary validation.
    fireEvent.change(screen.getByTestId('agent-feedback-email-input'), { target: { value: 'agent@example.com' } });
    fireEvent.click(screen.getByTestId('send-agent-feedback-btn'));
    expect(screen.getByTestId('agent-feedback-summary-error').textContent).toBe('请填写标题、问题描述或添加图片');

    // Fill summary, details, verify subject preview, attach and send.
    fireEvent.change(screen.getByTestId('agent-feedback-summary-input'), { target: { value: '建议新增快捷键' } });
    fireEvent.change(screen.getByTestId('agent-feedback-details-input'), { target: { value: '详细说明内容' } });
    expect(screen.getByTestId('agent-feedback-subject-preview').textContent).toBe(
      `主题：kesoku: [v${APP_VERSION}] 建议新增快捷键`,
    );

    const fileInput = screen.getByTestId('agent-feedback-image-input') as HTMLInputElement;
    const png = new File([new Uint8Array([1, 2, 3, 4])], 'shot.png', { type: 'image/png' });
    fireEvent.change(fileInput, { target: { files: [png] } });
    await waitFor(() => expect(screen.getByTestId('agent-feedback-image-name').textContent).toBe('shot.png'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('send-agent-feedback-btn'));
    });

    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(hrefs[0]).toContain('mailto:agent@example.com?subject=');
    // N4: on Web mailto, do not claim diagnostic logs are attached when nothing can be attached.
    expect(decodeURIComponent(hrefs[0] ?? '')).not.toContain('Diagnostic Logs: recent ~10 min attached');
    expect(useStore.getState().toasts.some((t) => t.text === '已打开邮件草稿；网页端请手动附上所选图片')).toBe(true);
    await waitFor(() => expect(document.querySelector('.k-sheet-root.is-closing, .k-sheet-root') === null || document.querySelector('.k-sheet-root.is-closing')).toBeTruthy());
  });

  it('uses native KesokuFeedback plugin with attachment, preserves form on cancel, and falls back on UNIMPLEMENTED', async () => {
    nativeMock.isNative = true;
    localStorage.setItem(AGENT_FEEDBACK_EMAIL_STORAGE_KEY, 'agent@example.com');

    render(<SettingsScreen onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('open-agent-feedback-btn'));
    fireEvent.change(screen.getByTestId('agent-feedback-summary-input'), { target: { value: '原生附件测试' } });
    const img = new File([new Uint8Array([9, 8, 7])], 'bug.jpg', { type: 'image/jpeg' });
    fireEvent.change(screen.getByTestId('agent-feedback-image-input'), { target: { files: [img] } });
    await waitFor(() => expect(screen.getByTestId('agent-feedback-image-name').textContent).toBe('bug.jpg'));

    // User cancels native compose sheet -> keeps form open and data intact.
    nativeMock.sendFeedbackEmail.mockResolvedValueOnce({ ok: false, mode: 'cancelled' });
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-agent-feedback-btn'));
    });
    expect(nativeMock.sendFeedbackEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'agent@example.com',
        subject: `kesoku: [v${APP_VERSION}] 原生附件测试`,
        fileName: 'bug.jpg',
        mimeType: 'image/jpeg',
        base64: 'CQgH',
      }),
    );
    expect((screen.getByTestId('agent-feedback-summary-input') as HTMLInputElement).value).toBe('原生附件测试');

    // Successful send clears inputs and shows toast.
    nativeMock.sendFeedbackEmail.mockResolvedValueOnce({ ok: true, mode: 'email' });
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-agent-feedback-btn'));
    });
    expect(useStore.getState().toasts.some((t) => t.text === '已打开邮件应用')).toBe(true);
    expect((screen.getByTestId('agent-feedback-summary-input') as HTMLInputElement).value).toBe('');

    // Native chooser fallback dropping attachment warns user via toast.
    fireEvent.click(screen.getByTestId('open-agent-feedback-btn'));
    fireEvent.change(screen.getByTestId('agent-feedback-summary-input'), { target: { value: '附件降级提示' } });
    const img2 = new File([new Uint8Array([4, 5, 6])], 'chooser.png', { type: 'image/png' });
    fireEvent.change(screen.getByTestId('agent-feedback-image-input'), { target: { files: [img2] } });
    await waitFor(() => expect(screen.getByTestId('agent-feedback-image-name').textContent).toBe('chooser.png'));
    nativeMock.sendFeedbackEmail.mockResolvedValueOnce({ ok: true, mode: 'chooser', attachmentDropped: true });
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-agent-feedback-btn'));
    });
    expect(useStore.getState().toasts.some((t) => t.text === '已打开邮件草稿；网页端请手动附上所选图片')).toBe(true);

    // Re-open, test UNIMPLEMENTED native plugin fallback -> anchor mailto.
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    fireEvent.click(screen.getByTestId('open-agent-feedback-btn'));
    fireEvent.change(screen.getByTestId('agent-feedback-summary-input'), { target: { value: '回退测试' } });
    nativeMock.sendFeedbackEmail.mockRejectedValueOnce(Object.assign(new Error('not implemented'), { code: 'UNIMPLEMENTED' }));
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-agent-feedback-btn'));
    });
    expect(anchorClick).toHaveBeenCalledTimes(1);
  });

  it('defaults diagnostic logs toggle ON, dispatches native logs + Gmail share toast, and routes plain mailto when logs OFF', async () => {
    nativeMock.isNative = true;
    localStorage.setItem(AGENT_FEEDBACK_EMAIL_STORAGE_KEY, 'agent@example.com');
    recordWebDiag('WS', 'connected to relay.example.net');

    render(<SettingsScreen onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('open-agent-feedback-btn'));

    const logsToggle = screen.getByTestId('agent-feedback-include-logs') as HTMLInputElement;
    expect(logsToggle.checked).toBe(true);

    // Logs ON does NOT bypass empty content gate
    fireEvent.click(screen.getByTestId('send-agent-feedback-btn'));
    expect(screen.getByTestId('agent-feedback-summary-error').textContent).toBe('请填写标题、问题描述或添加图片');

    // Fill title only (no image) with logs ON -> calls native sendFeedbackEmail with includeLogs + webLogText
    fireEvent.change(screen.getByTestId('agent-feedback-summary-input'), { target: { value: '日志自动附带测试' } });
    nativeMock.sendFeedbackEmail.mockResolvedValueOnce({ ok: true, mode: 'share', copiedRecipient: true });
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-agent-feedback-btn'));
    });
    expect(nativeMock.sendFeedbackEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'agent@example.com',
        includeLogs: true,
        webLogText: expect.stringContaining('connected to relay.example.net'),
      }),
    );
    expect(
      useStore.getState().toasts.some((t) => t.text === '已复制收件邮箱 — 请在分享菜单中选择 Gmail 并粘贴收件人'),
    ).toBe(true);

    // Re-open, uncheck logs toggle with no image -> uses anchor mailto instead of native bridge
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    fireEvent.click(screen.getByTestId('open-agent-feedback-btn'));
    fireEvent.change(screen.getByTestId('agent-feedback-summary-input'), { target: { value: '纯文本邮件' } });
    fireEvent.click(screen.getByTestId('agent-feedback-include-logs'));
    expect((screen.getByTestId('agent-feedback-include-logs') as HTMLInputElement).checked).toBe(false);
    nativeMock.sendFeedbackEmail.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-agent-feedback-btn'));
    });
    expect(nativeMock.sendFeedbackEmail).not.toHaveBeenCalled();
    expect(anchorClick).toHaveBeenCalledTimes(1);
  });

  it('prevents same-frame double-submit, close-animation clicks, and mid-flight close/reopen draft clobber', async () => {
    // 1. Web mailto: same-frame double-click fires strictly 1 anchor click.
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    localStorage.setItem(AGENT_FEEDBACK_EMAIL_STORAGE_KEY, 'agent@example.com');

    const { unmount } = render(<SettingsScreen onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('open-agent-feedback-btn'));
    fireEvent.change(screen.getByTestId('agent-feedback-summary-input'), { target: { value: '连点防重测试' } });
    const sendBtn = screen.getByTestId('send-agent-feedback-btn') as HTMLButtonElement;

    await act(async () => {
      sendBtn.click();
      sendBtn.click();
      await Promise.resolve();
    });
    expect(anchorClick).toHaveBeenCalledTimes(1);

    // 2. Re-open with non-empty summary, cancel (entering close animation while DOM stays mounted), then click Send ->
    // openRef=false blocks launch AND produces zero validation errors.
    fireEvent.click(screen.getByTestId('open-agent-feedback-btn'));
    fireEvent.change(screen.getByTestId('agent-feedback-summary-input'), { target: { value: '关闭动画拦截测试' } });
    const cancelBtn = screen.getByRole('button', { name: '取消' });
    const closingSendBtn = screen.getByTestId('send-agent-feedback-btn') as HTMLButtonElement;
    act(() => {
      cancelBtn.click();
      closingSendBtn.click();
    });
    expect(anchorClick).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('agent-feedback-summary-error')).toBeNull();
    unmount();

    // 3. Native bridge: same-frame double-click invokes sendFeedbackEmail once; closing & reopening mid-flight
    // prevents the stale completion from wiping or force-closing the reopened sheet.
    nativeMock.isNative = true;
    let resolveNative!: (v: { ok: boolean; mode: 'cancelled' | 'email' }) => void;
    nativeMock.sendFeedbackEmail.mockImplementationOnce(
      () => new Promise((resolve) => (resolveNative = resolve)),
    );

    render(<SettingsScreen onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('open-agent-feedback-btn'));
    fireEvent.change(screen.getByTestId('agent-feedback-summary-input'), { target: { value: '原生连点测试' } });
    const nativeSendBtn = screen.getByTestId('send-agent-feedback-btn') as HTMLButtonElement;

    act(() => {
      nativeSendBtn.click();
      nativeSendBtn.click();
    });
    expect(nativeMock.sendFeedbackEmail).toHaveBeenCalledTimes(1);
    expect(nativeSendBtn.disabled).toBe(true);
    expect(nativeSendBtn.getAttribute('aria-busy')).toBe('true');

    // Dismiss & reopen before native resolves -> stale completion does not clear summary or close reopened dialog.
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getByTestId('open-agent-feedback-btn'));
    await act(async () => {
      resolveNative({ ok: true, mode: 'email' });
      await Promise.resolve();
    });
    expect(screen.getByTestId('agent-feedback-dialog')).toBeTruthy();
    expect((screen.getByTestId('agent-feedback-summary-input') as HTMLInputElement).value).toBe('原生连点测试');
    expect((screen.getByTestId('send-agent-feedback-btn') as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByTestId('send-agent-feedback-btn').getAttribute('aria-busy')).toBeNull();
  });
});
